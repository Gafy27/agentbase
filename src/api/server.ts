// The session API for one local user. Every call is the local user, who presents the token in the config.
// Requests are parsed with zod, rows are zod-parsed by the store, and the only other input is the config.

import { createServer as httpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { json } from "node:stream/consumers";
import { WebSocketServer } from "ws";
import { z } from "zod";
import type { Config } from "../config.ts";
import { AgentChoice, DEFAULT_AGENT, agentForLogin, configuredAgents } from "../agents/registry.ts";
import { setRuntimeConfig } from "../runtime.ts";
import { ModelProvider } from "../credentials/credentials.ts";
import { scrub } from "../credentials/credentials.ts";
import { seal } from "../credentials/vault.ts";
import { checkKey, composeKey, configuredSandboxes, sandboxAdapters, sandboxNamed, SandboxProviderName } from "../sandbox/index.ts";
import type { Adapters } from "../ports.ts";
import { SandboxGoneError } from "../ports.ts";
import { ProviderTimeoutError } from "../sandbox/adapter.ts";
import { ConnectionName, DEFAULT_CONNECTION, KeyedProvider, ProviderName, SandboxId, SandboxRecordSchema } from "../sandbox/record.ts";
import { envOf, type Definition, type Env } from "../connectors/definition.ts";
import { registry } from "../connectors/registry.ts";
import type { ToolRouter } from "../composio/port.ts";
import { ToolSlug } from "../composio/slug.ts";
import { ConnectorName } from "../storage/entities.ts";
import {
  apiTokenUser, ConflictError, connectSubscription, createApiToken, createDeviceMachine, createMachine, deviceByToken, enabledToolIds, ensureApiToken,
  ensureToolIdentity, getMachine, init, listApiTokens, revokeApiToken,
  listAgentSessions, listConnections, listMachines, listSubscriptions, listToolConnections, markPaired, NotFoundError, putConnection, removeConnection,
  removeToolConnection, requestToolSync, saveToolConnection, sessionById, setToolEnabled, toolSyncOf, turnById, type Db,
} from "../storage/store.ts";
import { machineView, pairedAdesOf } from "../storage/entities.ts";
import { deleteMachine, endAgentSession, pauseMachine, resumeMachine, startAgentSession, syncMachineStates, type SessionDeps } from "../session/interactive.ts";
import { holdMachine } from "../session/hold.ts";
import { idleCheck } from "../session/idle.ts";
import { toolSweep } from "../composio/sweep.ts";
import { createAgent, ModelRefusedError, type Agent } from "../agent/turns.ts";
import { ApprovalBody, PermissionMode } from "../agent/approvals.ts";
import { Cause, CauseError } from "../agent/failures.ts";
import { serveTerminal, sshAttach } from "../session/terminal.ts";
import { RepoUrl } from "../session/workspace.ts";
import { dockerfileText, memoryBuildLock } from "../sandbox/provision.ts";
import { DeviceHub, DeviceResult, hashToken, newDeviceToken } from "./device.ts";
import { newApiToken } from "./tokens.ts";
import { bindLabels } from "../sandbox/sandboxplease/labels.ts";
import { ADES, PairAdeName, pairAdeNamed, relayHubsOf, type AdeDef } from "../ades/registry.ts";
import { installService, pairService, relayFlowOf, restoreRelay, serviceSettings, settingsOf, type AdeRelay } from "../ades/core.ts";
import { syncAdeGit } from "../ades/git.ts";
import { keepAdeLogins, syncAdeLogins } from "../ades/logins.ts";
import { DEFAULT_GIT_PROVIDER, isGitProvider } from "../connectors/git/registry.ts";
import { listGitRepos } from "../connectors/git/repos.ts";
import { forgeDetails } from "../connectors/git/provider.ts";
import { DeviceSignIns, SignInRefusedError } from "../connectors/github/sign-in.ts";
import { githubKeeper } from "../connectors/github/keep.ts";
import { adapterOf, runningSandbox } from "../session/interactive.ts";
import { listLiveSandboxMachines } from "../storage/store.ts";

// --- Request shapes ---

const MachineCreate = z.looseObject({ name: SandboxId, provider: ProviderName.optional() });
const SubscriptionAdd = z.strictObject({ provider: ModelProvider, credentials: z.string().min(1) });
const ApiTokenAdd = z.strictObject({ name: z.string().trim().min(1).max(60) });
// the key arrives once, in this body, and is never returned. Its shape is checked by the provider.
/** A key as one string, or, for a provider whose key has parts (its keyFields), the parts by field name, which the service joins. */
const ProviderAdd = z
  .strictObject({
    provider: KeyedProvider,
    name: ConnectionName.default(DEFAULT_CONNECTION),
    key: z.string().min(1).optional(),
    fields: z.record(z.string(), z.string()).optional(),
  })
  .refine((b) => (b.key === undefined) !== (b.fields === undefined), { message: "send either key or fields" });
// a secret connector takes its key once; an upstream connector takes its name, address and header.
const ConnectionAdd = z.looseObject({ connector: ConnectorName });
const ConnectionKey = z.strictObject({ key: z.string().min(1) });
/** A sign-in's start: the App's Client ID (config github.appClientId when absent) and a GitHub Enterprise Server URL (github.com when absent). */
const SignInStart = z.strictObject({ client_id: z.string().regex(/^[A-Za-z0-9._-]{1,100}$/).optional(), base_url: z.string().min(1).optional() });
const ProviderQuery = z.strictObject({ name: ConnectionName.default(DEFAULT_CONNECTION) });
const AgentSessionBody = z.strictObject({ name: SandboxId, agent: AgentChoice.optional(), model: z.string().min(1).optional(), repo: RepoUrl.optional(), resume: z.uuid().optional() });
const AgentSessionEndBody = z.strictObject({ name: SandboxId, session: z.uuid() });
const AgentSshBody = z.strictObject({ name: SandboxId, session: z.uuid(), publicKey: z.string().min(1) });
// a headless session is started with its machine and optionally its model. Its project is a repo URL (cloned from origin) or a git
// bundle of one commit, base64 (src/acp/core/project.ts): never both. Other fields the ACP adapter sends (subdir) are read by no route yet.
const Sha = z.string().regex(/^[0-9a-f]{40,64}$/, "a commit is 40 or 64 lowercase hex digits");
const TurnSessionBody = z.looseObject({
  machine: SandboxId, agent: AgentChoice.optional(), repo: RepoUrl.optional(), model: z.string().min(1).optional(), policy: PermissionMode.default(PermissionMode.enum.ask),
  bundle: z.base64().optional(), base_sha: Sha.optional(), patch: z.base64().optional(),
}).refine((b) => b.repo === undefined || b.bundle === undefined, "a session starts from a repo URL or a bundle, not both")
  .refine((b) => b.patch === undefined || b.bundle !== undefined, "a patch of uncommitted changes comes with the bundle of its commit")
  .refine((b) => (b.bundle === undefined) === (b.base_sha === undefined), "a bundle comes with its base_sha, and a base_sha with a bundle");
const AgentTurnBody = z.strictObject({ text: z.string().min(1) });
const AgentModelBody = z.strictObject({ model: z.string().min(1) });
const AdeBody = z.strictObject({ ade: PairAdeName });
/** Where a stream starts, and the one turn it follows when it names one (a prompt follows its own turn). */
const EventsQuery = z.object({ after: z.coerce.number().int().nonnegative().default(0), turn: z.uuid().optional() });
const EVENT_STREAM = "text/event-stream";
/** A day in milliseconds, for the stored login's lifetime (config `limits.loginDays`). */
const DAY_MS = 24 * 60 * 60 * 1000;

type Probe = typeof checkKey;
type Reply = [status: number, body: unknown];

/** the provider refused the key. The message is the provider's, with the key removed from it. */
class KeyRefusedError extends Error {}

interface Ctx {
  db: Db; user: string; probe: Probe; env: Env; session: SessionDeps; config: Config;
  req: IncomingMessage; res: ServerResponse; url: URL; id: string;
  /** The start command of each session this process started (src/session/terminal.ts). */
  commands: Map<string, string>; sshSeconds: number;
  /** A device call's machine id, set only when the device's own token was presented (src/api/device.ts). */
  device: string | null; hub: DeviceHub; pollMs: number;
  agent: Agent;
  /** The relays the paired apps pair through on this computer, by ADE name (src/ades/registry.ts relayHubsOf). */
  relays: Map<string, AdeRelay>;
  /** The GitHub App sign-ins in progress (src/connectors/github/sign-in.ts). */
  signIns: DeviceSignIns;
}

const body = <T extends z.ZodType>(c: Ctx, schema: T) => json(c.req).then((raw) => schema.parse(raw));

const routes: Record<string, (c: Ctx) => Promise<Reply | void>> = {
  // Each machine shows its `state` (running or paused) and its `kind` (sandbox or device). The state is brought in line with the provider first.
  "GET /machines": async (c) => {
    await syncMachineStates(c.db, c.session, c.user);
    return [200, listMachines(c.db, c.user).map((m) => ({ ...machineView(m), tool_sync: toolSyncView(c.db, c.user, m.id), ade_work: adeWorkOf(m.id) }))];
  },
  "GET /machines/:id": async (c) => {
    await syncMachineStates(c.db, c.session, c.user);
    return [200, machineView(getMachine(c.db, c.user, c.id))];
  },
  // Pause keeps the sandbox's disk and processes; resume starts it again (src/session/interactive.ts).
  "POST /machines/:id/pause": async (c) => {
    await pauseMachine(c.db, c.session, c.user, c.id);
    return [200, machineView(getMachine(c.db, c.user, c.id))];
  },
  "POST /machines/:id/resume": async (c) => {
    await resumeMachine(c.db, c.session, c.user, c.id);
    return [200, machineView(getMachine(c.db, c.user, c.id))];
  },
  // `agentbase acp --check`: the machine's state and each cause that would stop a session starting. Starts the sandbox if none runs.
  // `?agent=` names the agent to check for; the default agent otherwise.
  "POST /machines/:id/check": async (c) => [200, await c.agent.check(c.user, c.id, AgentChoice.optional().parse(c.url.searchParams.get("agent") ?? undefined))],
  // the agent sessions on a machine, newest first, to pick one to resume.
  "GET /machines/:id/sessions": async (c) => [200, listAgentSessions(c.db, c.user, getMachine(c.db, c.user, c.id).id)],
  // the repositories the person's git connection can see, for `agentbase <agent> <machine> --pick` (src/connectors/git/repos.ts).
  "GET /git/repos": async (c) => [200, await listGitRepos(c.db, c.session.secret, c.user, c.url.searchParams.get("provider") ?? DEFAULT_GIT_PROVIDER)],
  // the record's fields are checked by SandboxRecordSchema; the body only needs its name here.
  "POST /machines": async (c) => {
    const { name, provider, ...block } = await body(c, MachineCreate);
    if (provider === "device") return deviceMachine(c, name);
    const { machine, created } = createMachine(c.db, c.user, name, SandboxRecordSchema.parse({ provider, ...block }));
    return [created ? 201 : 200, machineView(machine)];
  },
  // The sandbox is destroyed at its provider first (src/session/interactive.ts deleteMachine): a destroy that fails leaves the machine in place.
  "DELETE /machines/:id": async (c) => {
    const machine = getMachine(c.db, c.user, c.id);
    await deleteMachine(c.db, c.session, c.user, c.id);
    // A deleted sandbox's relay stops, so its port stops listening (the port itself is kept: src/ades/t3/relay/hub.ts).
    if (machine.provider_sandbox_id !== null) for (const relay of c.relays.values()) await relay.stop(machine.provider_sandbox_id);
    return [204, undefined];
  },

  "GET /providers": async (c) => [200, listConnections(c.db, c.user)],
  "POST /providers": async (c) => {
    const { provider, name, key: given, fields } = await body(c, ProviderAdd);
    const { keyFields } = sandboxNamed(provider);
    if (fields && !keyFields) throw new KeyRefusedError(`a ${provider} key is one value: send it as key`);
    const secrets = [given ?? "", ...Object.values(fields ?? {})].filter(Boolean);
    let key: string;
    try {
      key = given ?? composeKey(keyFields!, fields!);
      await c.probe(provider, key);
    } catch (err) {
      throw new KeyRefusedError(`the ${provider} key was refused: ${scrub(err instanceof Error ? err.message : String(err), secrets)}`);
    }
    return [201, putConnection(c.db, c.user, provider, name, seal(c.session.secret, key))];
  },
  "DELETE /providers/:id": async (c) => {
    removeConnection(c.db, c.user, c.id, ProviderQuery.parse({ name: c.url.searchParams.get("name") ?? undefined }).name);
    return [204, undefined];
  },

  "GET /subscriptions": async (c) => [200, listSubscriptions(c.db, c.user)],

  // The API's tokens: names, and when each was made, last used and revoked. A value is shown once, when it is made, and never again.
  "GET /tokens": async (c) => [200, listApiTokens(c.db, c.user)],
  "POST /tokens": async (c) => {
    const { name } = await body(c, ApiTokenAdd);
    const token = newApiToken();
    createApiToken(c.db, c.user, name, hashToken(token));
    return [201, { name, token }];
  },
  "DELETE /tokens/:name": async (c) => {
    revokeApiToken(c.db, c.user, c.id);
    return [204, undefined];
  },
  // The registered agents, so clients list them instead of keeping their own copy: name, label, CLI binary, login provider and models.
  "GET /agents": async () => [200, configuredAgents().map((a) => ({ name: a.name, label: a.label, binary: a.binary, provider: a.login.provider, apiKey: a.login.fromApiKey !== undefined, models: a.models }))],
  // The sizes each sandbox provider allows (src/sandbox/sandbox.ts), so a form offers only those, and the fields of a key with several.
  "GET /sandbox-providers": async () => [200, configuredSandboxes().map((p) => ({ name: p.name, sizes: p.limits.sizes, ...(p.keyFields && { keyFields: p.keyFields }) }))],

  // The login file of an agent, which the person copies into their sandboxes (src/agents/login.ts). The token is never sent back.
  "POST /subscriptions": async (c) => {
    const { provider, credentials } = await body(c, SubscriptionAdd);
    const agent = agentForLogin(provider);
    if (!agent) throw new ConflictError(`no agent takes a ${provider} login`);
    agent.login.parse(credentials); // refused before anything is stored when it is not that agent's login
    const expiresAt = new Date(Date.now() + c.config.limits.loginDays * DAY_MS);
    connectSubscription(c.db, c.user, provider, seal(c.session.secret, credentials), expiresAt);
    // The new login reaches the ADEs on the user's running machines now, not at their next pairing (src/ades/logins.ts). In the background,
    // and only on sandboxes already running: connecting a login starts no machine.
    void keepRunningAdeLogins(c);
    return [201, { provider, expires_at: expiresAt.toISOString() }];
  },

  // starts an interactive agent session on a machine, and returns the command the CLI runs there.
  "POST /agent-session": async (c) => {
    const { name, ...options } = await body(c, AgentSessionBody);
    const start = await startAgentSession(c.db, c.session, c.user, name, options);
    c.commands.set(start.session, start.command);
    return [201, start];
  },
  // The ssh attach category (src/session/terminal.ts): the CLI sends its own public key, and gets credentials for it.
  "POST /agent-session/ssh": async (c) => {
    const { name, session, publicKey } = await body(c, AgentSshBody);
    return [201, await sshAttach(c.db, c.session, c.user, name, session, publicKey, c.sshSeconds, c.commands)];
  },
  // The session has ended: the login the agent may have refreshed in the sandbox is read back and stored.
  "POST /agent-session/end": async (c) => {
    const { name, session } = await body(c, AgentSessionEndBody);
    await endAgentSession(c.db, c.session, c.user, name, session);
    return [204, undefined];
  },

  // an agent session, driven by the ACP adapter. A session is created per client session; each prompt is one turn; the events stream
  // resumes from `after`. A turn that is already running is a 409.
  "POST /agent-sessions": async (c) => {
    const { machine, agent, repo, model, policy, bundle, base_sha, patch } = await body(c, TurnSessionBody);
    const source = bundle === undefined || base_sha === undefined ? undefined : { base_sha, bytes: Buffer.from(bundle, "base64") };
    return [201, c.agent.create(c.user, machine, { agent, repo, model, policy, bundle: source, patch: patch === undefined ? undefined : Buffer.from(patch, "base64") })];
  },
  // ACP session/load: a session the server holds, with the model its next turn runs and the models its agent runs.
  "GET /agent-sessions/:id": async (c) => [200, c.agent.get(c.user, c.id)],
  // ACP session/set_model: the model the session's next turn runs. An id its agent does not run is refused (422).
  "POST /agent-sessions/:id/model": async (c) => {
    const { model } = await body(c, AgentModelBody);
    c.agent.setModel(c.user, c.id, model);
    return [204, undefined];
  },
  "POST /agent-sessions/:id/turns": async (c) => {
    const { text } = await body(c, AgentTurnBody);
    return [202, c.agent.startTurn(c.user, c.id, text)];
  },
  "GET /agent-sessions/:id/events": async (c) => {
    const { after, turn } = EventsQuery.parse(Object.fromEntries(c.url.searchParams));
    // The session and the turn are checked before the stream starts, so an unknown one is a 404 and not an empty stream.
    sessionById(c.db, c.user, c.id);
    if (turn !== undefined && turnById(c.db, c.user, turn).session !== c.id) throw new NotFoundError(`no turn ${turn} in this session`);
    let closed = false;
    c.res.on("close", () => (closed = true));
    c.res.writeHead(200, { "content-type": EVENT_STREAM, "cache-control": "no-cache" });
    for await (const event of c.agent.events(c.user, c.id, after, () => closed, turn)) {
      c.res.write(`id: ${event.id}\nevent: ${event.kind}\ndata: ${JSON.stringify(event)}\n\n`);
    }
    c.res.end();
    return undefined;
  },
  // The client's answer to a tool call the hook holds. The request id is in the body: the router takes one id per path.
  "POST /agent-sessions/:id/approvals": async (c) => {
    const { request, decision } = await body(c, ApprovalBody);
    await c.agent.answer(c.user, c.id, request, decision);
    return [204, undefined];
  },
  "POST /agent-sessions/:id/cancel": async (c) => {
    await c.agent.cancel(c.user, c.id);
    return [204, undefined];
  },
  "POST /agent-sessions/:id/end": async (c) => {
    await c.agent.end(c.user, c.id);
    return [204, undefined];
  },

  // The device side (docs/devices.md). The device's own token is checked before these run (the handler below).
  "POST /device/poll": async (c) => {
    if (c.device === null) return [401, undefined];
    const job = await c.hub.poll(c.device, c.pollMs);
    return job ? [200, job] : [204, undefined];
  },
  "POST /device/result": async (c) => {
    if (c.device === null) return [401, undefined];
    const result = await body(c, DeviceResult);
    if (!c.hub.report(c.device, result)) throw new NotFoundError("no command waits for this result");
    return [204, undefined];
  },

  // ADEs (src/ades/registry.ts): each one's name, label and kind, and for a paired app its desktop version on this computer (null when none).
  "GET /ades": async (c) => [200, await Promise.all(ADES.map((a) => adeView(a, c.config)))],
  // Installs a service ADE on a machine at the desktop app's version, pairs it, and returns the pairing link once. Nothing stores the link.
  "POST /machines/:id/install-ade": async (c) => [200, { link: await adeLink(c, true) }],
  // Creates a new pairing link for an ADE already on the machine. It never installs or restarts the ADE while it is busy.
  "POST /machines/:id/pair-ade": async (c) => [200, { link: await adeLink(c, false) }],

  // A connection never shows its key. A sign-in shows the account it signed in as and when its token ends (the server renews it before then).
  "GET /connections": async (c) => [200, listToolConnections(c.db, c.user).map(({ details, ...row }) => {
    const signedInAs = forgeDetails(row.connector, details)?.app?.login;
    return { ...row, ...(signedInAs ? { signed_in_as: signedInAs } : {}) };
  })],
  // signIn names a way to connect with no key pasted; a GitHub App sign-in also says whether the server has the App's Client ID configured.
  "GET /connectors": async (c) => [200, registry.filter((d) => d.connect !== "none").map((d) => ({
    name: d.name, connect: d.connect, fields: d.fields, git: isGitProvider(d.name),
    ...(d.signIn ? { sign_in: { kind: d.signIn, app_client_id: c.config.github.appClientId ?? null } } : {}),
  }))],
  // A sign-in with no key pasted (src/connectors/github/sign-in.ts): the start gives the code the person types at GitHub; each poll asks
  // GitHub once whether they approved, and saves the connection when they did.
  "POST /connections/:id/sign-in": async (c) => {
    const def = registry.find((d) => d.name === c.id && d.signIn === "github-app");
    if (!def) throw new NotFoundError(`no connector named ${c.id} signs in without a key`);
    return [200, await c.signIns.start(c.user, await body(c, SignInStart))];
  },
  "POST /connections/sign-ins/:id": async (c) => {
    const answer = await c.signIns.poll(c.db, c.session.secret, c.user, c.id);
    // A forge sign-in reaches paired T3 agents now, not at the next session (src/ades/git.ts).
    if (answer.state === "connected") void keepRunningAdeLogins(c);
    return [200, answer];
  },
  "POST /connections": async (c) => {
    const { connector, ...fields } = await body(c, ConnectionAdd);
    const def = registry.find((d) => d.name === connector && d.connect === "secret");
    if (!def) throw new NotFoundError(`no connector named ${connector} takes a key`);
    return addSecret(c, def, fields);
  },
  // Tools (Composio, src/composio/): a tool is a Composio toolkit slug. The CLI and the desktop app use these routes too. Enabling checks the slug with Composio.
  "GET /tools": async (c) => [200, enabledToolIds(c.db, c.user).map((tool) => ({ tool }))],
  // The catalog is every toolkit Composio has; connected is the subset this person has connected, by slug. Both need Composio.
  "GET /tools/catalog": async (c) => [200, await requireRouter(c).catalog()],
  "GET /tools/connected": async (c) => [200, (await requireRouter(c).connectedToolkits(ensureToolIdentity(c.db, c.user))).map((tool) => ({ tool }))],
  "POST /tools/:id/enable": async (c) => [200, await enableTool(c, toolSlug(c.id))],
  "DELETE /tools/:id": async (c) => {
    const tool = toolSlug(c.id);
    setToolEnabled(c.db, c.user, tool, false);
    requestToolSync(c.db, c.user);
    return [200, { tool, enabled: false }];
  },
  "POST /tools/:id/connect": async (c) => {
    const tool = toolSlug(c.id);
    const session = await requireRouter(c).create(ensureToolIdentity(c.db, c.user), { toolkits: [tool], mcp: false, directTools: false });
    return [200, { url: await session.connectLink(tool) }];
  },
  "DELETE /connections/:id": async (c) => {
    removeToolConnection(c.db, c.user, c.id);
    return [204, undefined];
  },
};

/** Syncs the ADE agents' logins on each of the user's running machines that has a paired ADE. Never throws (keepAdeLogins logs). */
async function keepRunningAdeLogins(c: Ctx): Promise<void> {
  try {
    const machines = listMachines(c.db, c.user).filter((m) => m.state === "running" && m.provider_sandbox_id !== null && pairedAdesOf(m.paired_ades).length > 0);
    await Promise.all(machines.map((m) => {
      const id = m.provider_sandbox_id!;
      const adapter = adapterOf(c.db, c.session, c.user, m);
      return keepAdeLogins(
        c.db, c.session.secret, c.user, m,
        (command) => adapter.run(id, command),
        (command) => adapter.runAsRoot(id, command),
      );
    }));
  } catch (err) {
    console.error(`ADE agent logins not synced after a new login: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * What GET /ades lists for one ADE: its name, label and kind. A paired app also has where it lists machines (for a delete's note), the
 * scheme its pairing link uses (what the desktop app may open), where in the app the link is pasted when it is not opened, and the version of its desktop app on this computer (null when none).
 */
async function adeView(def: AdeDef, cfg: Config) {
  if (def.kind === "terminal") return { name: def.name, label: def.label, kind: def.kind };
  return { name: def.name, label: def.label, kind: def.kind, removeFrom: def.removeFrom, scheme: def.scheme, pasteInto: def.pasteInto ?? null, desktop: await def.desktopVersion(settingsOf(def, cfg)) };
}

/** Installs (or only pairs) a paired ADE on the machine named in the path, and records the pairing. The link goes back to the caller only. */
/**
 * An ADE install or pairing in progress, or the last one that failed, per machine and ADE (key: `machineId:ade`). It lives in memory and
 * GET /machines returns it, so a refreshed desktop app shows an install still running instead of offering another one.
 */
const adeWork = new Map<string, { state: "installing" | "failed"; error?: string; since: string }>();

async function adeLink(c: Ctx, install: boolean): Promise<string> {
  const { ade } = await body(c, AdeBody);
  const machine = getMachine(c.db, c.user, c.id);
  const key = `${machine.id}:${ade}`;
  if (adeWork.get(key)?.state === "installing") throw new ConflictError(`${ade} is already being installed on ${machine.name}`);
  adeWork.set(key, { state: "installing", since: new Date().toISOString() });
  try {
    // Held while it pairs, so the idle check does not pause the machine under it (src/session/hold.ts).
    const link = await holdMachine(machine.id, () => adeLinkHeld(c, ade, install));
    adeWork.delete(key);
    return link;
  } catch (err) {
    adeWork.set(key, { state: "failed", error: failureText(err), since: new Date().toISOString() });
    throw err;
  }
}

/** The message of a failed install, with the command's stderr when there is one: a bare "exit status 1" says nothing. */
function failureText(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const stderr = (err as { result?: { stderr?: unknown } } | null)?.result?.stderr;
  if (typeof stderr !== "string" || stderr.trim() === "") return message;
  return `${message}: ${stderr.trim()}`.slice(0, 4000);
}

/** The ADE work of one machine, by ADE name, for GET /machines. */
function adeWorkOf(machineId: string) {
  return Object.fromEntries([...adeWork].filter(([key]) => key.startsWith(`${machineId}:`)).map(([key, work]) => [key.slice(machineId.length + 1), work]));
}

async function adeLinkHeld(c: Ctx, ade: string, install: boolean): Promise<string> {
  const def = pairAdeNamed(ade);
  const machine = getMachine(c.db, c.user, c.id);
  const desktop = await def.desktopVersion(settingsOf(def, c.config));
  if (desktop === null) throw new ConflictError(`${def.label} is not installed on this computer: install its desktop app first`);
  const adapter = adapterOf(c.db, c.session, c.user, machine);
  const id = await runningSandbox(c.db, c.session, adapter, c.user, machine);
  // The pairing label is the machine's name, so T3 shows each machine's environment under its own name (not one shared default).
  const svc = { ...serviceSettings(def, c.config, sandboxNamed(machine.provider)), pairLabel: machine.name };
  const input = { ops: adapter, provider: machine.provider, supervisor: sandboxNamed(machine.provider).supervisor, id, def, svc, desktop, relay: relayFlowOf(def, c.config, c.relays.get(def.name)), wait:{ timeoutMs: c.config.timeouts.installMinutes * 60_000, pollMs: c.config.timeouts.sandboxPollMs } };
  // The agents the ADE starts are signed in with the user's stored logins, before the ADE (re)starts and checks them (src/ades/logins.ts).
  // A failure here does not stop the pairing: the ADE still runs, and the next session, turn or pairing syncs again.
  await syncAdeLogins(c.db, c.session.secret, c.user, (command) => adapter.run(id, command))
    .catch((err) => console.error(`machine ${machine.name}: ADE agent logins not synced: ${err instanceof Error ? err.message : String(err)}`));
  await syncAdeGit(c.db, c.session.secret, c.user, (command) => adapter.run(id, command), (command) => adapter.runAsRoot(id, command))
    .catch((err) => console.error(`machine ${machine.name}: ADE git credentials not synced: ${err instanceof Error ? err.message : String(err)}`));
  const link = install ? await installService(input) : await pairService(input);
  markPaired(c.db, c.user, machine.name, def.name);
  return link;
}

/**
 * Restores each live machine's relays after the server restarted, so T3 Code stays connected without a new pairing (core.ts restoreRelay).
 * Nothing is sent to the sandboxes. One that cannot be restored is logged, and the rest go on.
 */
async function restoreRelays(db: Db, session: SessionDeps, cfg: Config, relays: Map<string, AdeRelay>): Promise<void> {
  for (const machine of listLiveSandboxMachines(db)) {
    for (const [name, hub] of relays) {
      if (!pairedAdesOf(machine.paired_ades).includes(name)) continue;
      const def = pairAdeNamed(name);
      try {
        await restoreRelay({ ops: adapterOf(db, session, machine.user_id, machine), id: machine.provider_sandbox_id!, def, cfg, hub, provider: sandboxNamed(machine.provider), label: machine.name });
      } catch (err) {
        console.error(`machine ${machine.name}: ${def.label} relay not restored: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
}

/** A device is a machine whose computer runs the daemon. Its token is returned here once; only its hash is stored. */
function deviceMachine(c: Ctx, name: string): Reply {
  const token = newDeviceToken();
  const machine = createDeviceMachine(c.db, c.user, name, hashToken(token));
  return [201, { ...machineView(machine), token }];
}

/** A tool's slug from the path: well formed, and not a git forge (those connect in the repositories view). */
function toolSlug(id: string): string {
  const slug = ToolSlug.parse(id);
  if (isGitProvider(slug)) throw new ConflictError(`${slug} is a git forge: connect it in the repositories, not as a tool`);
  return slug;
}

/** A machine's tool sync as the Machines view shows it: when it last synced, what it could not do, and what it did not try (src/composio/sweep.ts). */
function toolSyncView(db: Db, user: string, machine: string) {
  const sync = toolSyncOf(db, user, machine);
  return { synced_at: sync.syncedAt, error: sync.error, note: sync.note, next_at: sync.nextAt, failures: sync.failures, due: sync.due };
}

/** The Composio router, or a conflict that says the control plane has no key. */
function requireRouter(c: Ctx): ToolRouter {
  const router = c.session.tools.router;
  if (!router) throw new ConflictError("the tools run on Composio, which this control plane has no key for: set COMPOSIO_API_KEY");
  return router;
}

/** Enables a tool once Composio has a toolkit by its slug, so a typo is refused here and not at the next launch. */
async function enableTool(c: Ctx, tool: string): Promise<{ tool: string; enabled: true }> {
  if (!(await requireRouter(c).toolkitExists(tool))) throw new NotFoundError(`Composio has no toolkit named ${tool}`);
  ensureToolIdentity(c.db, c.user);
  setToolEnabled(c.db, c.user, tool, true);
  requestToolSync(c.db, c.user);
  return { tool, enabled: true };
}

/** A secret connection: seal the key (or a connector-specific plaintext from directStore), never return it. */
function addSecret(c: Ctx, def: Definition, fields: Record<string, unknown>): Reply {
  const hooks = def.hooks(envOf(def, c.env));
  let reply: Reply;
  if (hooks.directStore) {
    const key = z.string().min(1).parse(fields.key);
    const made = hooks.directStore({ ...fields, key });
    const id = saveToolConnection(c.db, c.user, {
      connector: def.name, account: made.account, sealed: seal(c.session.secret, made.plain), details: made.details,
    });
    reply = [201, { id, connector: def.name, account: made.account, host: made.account || undefined }];
  } else {
    const { key } = ConnectionKey.parse(fields);
    const id = saveToolConnection(c.db, c.user, { connector: def.name, account: "", sealed: seal(c.session.secret, key) });
    reply = [201, { id, connector: def.name }];
  }
  // A forge token reaches paired T3 agents now, not at the next session (src/ades/git.ts).
  if (isGitProvider(def.name)) void keepRunningAdeLogins(c);
  return reply;
}

const send = (res: ServerResponse, status: number, payload: unknown) =>
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(payload));

function statusOf(err: unknown): number {
  if (err instanceof z.ZodError || err instanceof SyntaxError) return 400;
  if (err instanceof NotFoundError) return 404;
  if (err instanceof ConflictError) return 409;
  if (err instanceof KeyRefusedError || err instanceof ModelRefusedError || err instanceof SignInRefusedError) return 422;
  if (err instanceof SandboxGoneError) return 410;
  return 500;
}

/**
 * Matches a request to a route. A `:name` segment takes any value and is the id. A literal segment must be equal. Returns the route's
 * handler and its id, or null when none matches.
 */
function matchRoute(method: string, pathname: string): { handler: (typeof routes)[string]; id: string } | null {
  const parts = pathname.split("/");
  for (const [pattern, handler] of Object.entries(routes)) {
    const [verb, path] = [pattern.slice(0, pattern.indexOf(" ")), pattern.slice(pattern.indexOf(" ") + 1)];
    const want = path.split("/");
    if (verb !== method || want.length !== parts.length) continue;
    const params: string[] = [];
    const matched = want.every((segment, i) => {
      if (segment.startsWith(":")) return params.push(parts[i]!) > 0;
      return segment === parts[i];
    });
    if (matched) return { handler, id: decodeURIComponent(params[0] ?? "") };
  }
  return null;
}

/** The provider and agent names config.json gives must be registered ones, so a typo stops the server instead of being ignored. */
function checkNames(config: Config): void {
  const unknown = [
    ...Object.keys(config.sandbox.sizes), ...Object.keys(config.sandbox.defaultSizes),
  ].filter((name) => !SandboxProviderName.safeParse(name).success).map((name) => `sandbox provider ${name}`);
  const agents = [...Object.keys(config.agents), ...(config.defaultAgent ? [config.defaultAgent] : [])];
  unknown.push(...agents.filter((name) => !AgentChoice.safeParse(name).success).map((name) => `agent ${name}`));
  if (unknown.length > 0) throw new Error(`config.json names no such ${unknown.join(", ")}`);
  dockerfileText(config.image.args); // throws on an ARG image/Dockerfile does not declare
}

export function createServer(db: Db, { config, secret, probe = checkKey, router = null, sandbox = sandboxAdapters(config), hub = new DeviceHub(), relays = relayHubsOf(config, secret), signIns = new DeviceSignIns(), idle = false }:
  {
    config: Config; secret: Buffer; probe?: Probe; router?: ToolRouter | null; sandbox?: Adapters["sandbox"]; hub?: DeviceHub; relays?: Map<string, AdeRelay>;
    signIns?: DeviceSignIns;
    /** Runs the idle check, which pauses the user's idle sandboxes (src/session/idle.ts), while the server is open. The server process sets it. */
    idle?: boolean;
  }): Server {
  checkNames(config);
  setRuntimeConfig(config);
  bindLabels(db); // the provider labels a provider cannot keep (src/sandbox/sandboxplease/labels.ts)
  const user = init(db);
  // The config's token is one of the API's tokens, kept as its hash (src/api/tokens.ts). A token revoked since stays revoked.
  if (config.token) ensureApiToken(db, user, hashToken(config.token));
  const session: SessionDeps = {
    secret, tools: { env: config.connectors, router, composio: config.composio }, sandbox, defaultAgent: config.defaultAgent ?? DEFAULT_AGENT, buildLock: memoryBuildLock(),
    machineSyncMs: config.timeouts.machineSyncSeconds * 1000,
  };
  const commands = new Map<string, string>();
  const terminals = new WebSocketServer({ noServer: true });
  const agent = createAgent({
    db, session, timing: {
      pollMs: config.timeouts.turnPollMs, pollMaxMs: config.timeouts.turnPollMaxMs, pollGrowth: config.timeouts.turnPollGrowth,
      providerRetries: config.timeouts.turnProviderRetries, streamMs: config.timeouts.eventStreamMs, approvalSeconds: config.timeouts.approvalSeconds,
      approvalGraceSeconds: config.timeouts.approvalGraceSeconds,
    },
  });
  // A turn left running by a restart goes on now, not when a client next opens its stream.
  agent.resume();
  const server = httpServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const bearer = req.headers.authorization?.replace(/^Bearer /, "") ?? "";
      // A device call carries the device's own token; every other call carries the config's token.
      const device = url.pathname.startsWith("/device/") ? deviceByToken(db, hashToken(bearer)) : null;
      const allowed = url.pathname.startsWith("/device/") ? device !== null : apiTokenUser(db, hashToken(bearer)) === user;
      if (!allowed) return void res.writeHead(401).end();

      const matched = matchRoute(req.method ?? "", url.pathname);
      if (!matched) return void send(res, 404, { error: "not found" });

      const reply = await matched.handler({
        db, user, probe, env: config.connectors, session, config, req, res, url, id: matched.id,
        commands, sshSeconds: config.timeouts.sshCertificateSeconds,
        device: device?.id ?? null, hub, pollMs: config.timeouts.devicePollSeconds * 1000, agent, relays, signIns,
      });
      if (reply) send(res, ...reply);
    } catch (err) {
      if (res.headersSent) return void res.end();
      // A cause the server names is answered with its status and the cause, so each client shows the one text for it.
      const named = err instanceof ProviderTimeoutError ? new CauseError(Cause.enum.provider_down, err.message) : err;
      if (named instanceof CauseError) return void send(res, named.status, { error: named.message, cause: named.cause, agent: named.agent });
      const status = statusOf(err);
      if (status === 500) console.error(err);
      send(res, status, err instanceof z.ZodError ? { error: "invalid request", issues: err.issues }
        : { error: status === 500 ? "internal error" : (err as Error).message });
    }
  });
  // The websocket terminal (src/session/terminal.ts). The token is checked before the upgrade, so a refused client gets a 401 and nothing else.
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== "/agent-session/terminal") return void socket.destroy();
    if (apiTokenUser(db, hashToken(req.headers.authorization?.replace(/^Bearer /, "") ?? "")) !== user) {
      return void socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    }
    terminals.handleUpgrade(req, socket, head, (ws) => void serveTerminal(ws, db, session, user, Object.fromEntries(url.searchParams), commands));
  });
  if (idle) {
    const check = idleCheck(db, session, user, config);
    // The tool sweep brings the agents' tool entries in step on the running machines (src/composio/sweep.ts). Its state is in the database.
    const sweep = toolSweep({
      db, router, composio: config.composio,
      runner: (owner, machine) => {
        const adapter = adapterOf(db, session, owner, machine);
        const id = machine.provider_sandbox_id!;
        return (command) => adapter.run(id, command);
      },
    });
    // GitHub App sign-ins are renewed before their token ends, and each renewed token reaches the running sandboxes (src/connectors/github/keep.ts).
    const keeper = githubKeeper({
      db, secret, sweepSeconds: config.github.renewSweepSeconds,
      runner: (owner, machine) => {
        const adapter = adapterOf(db, session, owner, machine);
        const id = machine.provider_sandbox_id!;
        return (command) => adapter.run(id, command);
      },
    });
    server.on("listening", () => {
      check.start();
      sweep.start();
      keeper.start();
      void restoreRelays(db, session, config, relays);
    });
    server.on("close", () => {
      check.stop();
      sweep.stop();
      keeper.stop();
      for (const relay of relays.values()) void relay.close();
    });
  }
  return server;
}
