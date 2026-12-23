// The control plane's API on web Request and Response: the route handlers and the token check. The route table and every shape on the wire
// are the contract's (contract/routes.ts): each handler answers with a value the contract names, and `respond` sends it parsed against
// that shape. The local server (src/api/server.ts) and the Worker both run `createApi(...).handle(request)`. Requests are parsed with the
// contract's schemas and rows are zod-parsed by the store. Nothing here imports a host module (src/ports.test.ts checks the import graph).

import { z } from "zod";
import { contract, requestInput, respond, routeKey, type Handlers, type Key, type Reply, type Spec } from "../contract/routes.ts";
import * as providers from "../contract/providers.ts";
import { AgentChoice, DEFAULT_AGENT, agentForLogin, configuredAgents } from "../agents/registry.ts";
import type { Config } from "../config.ts";
import { setRuntimeConfig } from "../runtime.ts";
import { ModelProvider } from "../credentials/credentials.ts";
import { scrub } from "../credentials/credentials.ts";
import { seal } from "../credentials/vault.ts";
import { checkKey, composeKey, configuredSandboxes, sandboxAdapters, sandboxNamed, SandboxProviderName } from "../sandbox/index.ts";
import type { Adapters } from "../ports.ts";
import { SandboxGoneError } from "../ports.ts";
import { ProviderTimeoutError } from "../sandbox/adapter.ts";
import { ConnectionName, DEFAULT_CONNECTION, KeyedProvider, ProviderName, SandboxRecordSchema } from "../sandbox/record.ts";
import { envOf, type Definition, type Env } from "../connectors/definition.ts";
import { registry } from "../connectors/registry.ts";
import type { ToolRouter } from "../composio/port.ts";
import { ToolSlug } from "../composio/slug.ts";
import {
  apiTokenUser, ConflictError, connectSubscription, createApiToken, createDeviceMachine, createMachine, deviceByToken, enabledToolIds, ensureApiToken,
  ensureToolIdentity, getMachine, init, listAgentSessions, listApiTokens, listConnections, listMachines, listSubscriptions, listToolConnections, markPaired,
  NotFoundError, putConnection, removeConnection, removeToolConnection, requestToolSync, revokeApiToken, saveToolConnection, sessionById, setToolEnabled,
  toolSyncOf, turnById, type Db,
} from "../storage/store.ts";
import { machineView, pairedAdesOf } from "../storage/entities.ts";
import { deleteMachine, endAgentSession, pauseMachine, resumeMachine, startAgentSession, syncMachineStates, type SessionDeps } from "../session/interactive.ts";
import { holdMachine } from "../session/hold.ts";
import { createAgent, ModelRefusedError, type Agent } from "../agent/turns.ts";
import { PermissionMode } from "../agent/approvals.ts";
import { Cause, CauseError } from "../agent/failures.ts";
import { sshAttach } from "../session/terminal.ts";
import { RepoUrl } from "../session/workspace.ts";
import { dockerfileText, memoryBuildLock } from "../sandbox/provision.ts";
import { DeviceHub, hashToken, newDeviceToken } from "./device.ts";
import { newApiToken } from "./tokens.ts";
import { ADES, PairAdeName, pairAdeNamed, relayHubsOf, type AdeDef } from "../ades/registry.ts";
import { installService, pairService, relayFlowOf, serviceSettings, settingsOf, type AdeRelay } from "../ades/core.ts";
import { syncAdeGit } from "../ades/git.ts";
import { keepAdeLogins, syncAdeLogins } from "../ades/logins.ts";
import { DEFAULT_GIT_PROVIDER, isGitProvider } from "../connectors/git/registry.ts";
import { listGitRepos } from "../connectors/git/repos.ts";
import { forgeDetails } from "../connectors/git/provider.ts";
import { DeviceSignIns, SignInRefusedError } from "../connectors/github/sign-in.ts";
import { githubAppFromEnv, installedAccounts, installPageUrl } from "../connectors/github/app.ts";
import { adapterOf, runningSandbox } from "../session/interactive.ts";

/** A day in milliseconds, for the stored login's lifetime (config `limits.loginDays`). */
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The domain checks a route makes beyond the contract's wire shape: a provider, agent or ADE name is one the registry holds, a repo URL is
 * the form git takes. A check that fails is a 400 with the issue, the same as a shape that fails.
 */
const Domain = {
  provider: KeyedProvider,
  modelProvider: ModelProvider,
  agent: AgentChoice,
  repo: RepoUrl,
  ade: PairAdeName,
  tool: ToolSlug,
  connection: ConnectionName,
  permission: PermissionMode,
};

type Probe = typeof checkKey;

/** The local host's context for one request: the database, the config, the session dependencies and the process-wide services. */
interface Ctx {
  db: Db; user: string; probe: Probe; env: Env; session: SessionDeps; config: Config;
  request: Request;
  /** The start command of each session this process started (src/session/terminal.ts). */
  commands: Map<string, string>; sshSeconds: number;
  /** The device whose own token the request carried; null for every other route (src/api/device.ts). */
  device: string | null; hub: DeviceHub; pollMs: number;
  agent: Agent;
  /** The relays the paired apps pair through on this computer, by ADE name (src/ades/registry.ts relayHubsOf). */
  relays: Map<string, AdeRelay>;
  /** The GitHub App sign-ins in progress (src/connectors/github/sign-in.ts). */
  signIns: DeviceSignIns;
}

/** One handler per contract route (Handlers, contract/routes.ts): each gets its parsed input and the host's context, and answers with a value the contract names. */
const routes: Handlers<Ctx> = {
  // Each machine shows its `state` (running or paused) and its `kind` (sandbox or device). The state is brought in line with the provider first.
  "GET /machines": async (_i, c) => {
    await syncMachineStates(c.db, c.session, c.user);
    return listMachines(c.db, c.user).map((m) => ({ ...machineView(m), tool_sync: toolSyncView(c.db, c.user, m.id), ade_work: adeWorkOf(m.id) }));
  },
  "GET /machines/:id": async ({ params }, c) => {
    await syncMachineStates(c.db, c.session, c.user);
    return machineView(getMachine(c.db, c.user, params.id));
  },
  // Pause keeps the sandbox's disk and processes; resume starts it again (src/session/interactive.ts).
  "POST /machines/:id/pause": async ({ params }, c) => {
    await pauseMachine(c.db, c.session, c.user, params.id);
    return machineView(getMachine(c.db, c.user, params.id));
  },
  "POST /machines/:id/resume": async ({ params }, c) => {
    await resumeMachine(c.db, c.session, c.user, params.id);
    return machineView(getMachine(c.db, c.user, params.id));
  },
  // `agentbase acp --check`: the machine's state and each cause that would stop a session starting. Starts the sandbox if none runs.
  // `?agent=` names the agent to check for; the default agent otherwise.
  "POST /machines/:id/check": async ({ params, query }, c) => {
    const agent = Domain.agent.optional().parse(query.agent);
    const checked = await c.agent.check(c.user, params.id, agent);
    return { ...checked, machine: { ...checked.machine, kind: checked.machine.kind === "device" ? "device" : "sandbox" } };
  },
  // the agent sessions on a machine, newest first, to pick one to resume.
  "GET /machines/:id/sessions": async ({ params }, c) => listAgentSessions(c.db, c.user, getMachine(c.db, c.user, params.id).id),
  // The repositories the person's git connection can see is a separate route (GET /git/repos).
  "GET /git/repos": async ({ query }, c) => listGitRepos(c.db, c.session.secret, c.user, query.provider ?? DEFAULT_GIT_PROVIDER),
  // The record's fields are checked by SandboxRecordSchema; the body only needs its name here.
  "POST /machines": async ({ body }, c) => {
    const { name, provider, ...block } = body;
    if (provider === "device") return deviceMachine(c, name);
    const { machine } = createMachine(c.db, c.user, name, SandboxRecordSchema.parse({ provider, ...block }));
    return machineView(machine);
  },
  // The sandbox is destroyed at its provider first (src/session/interactive.ts deleteMachine): a destroy that fails leaves the machine in place.
  "DELETE /machines/:id": async ({ params }, c) => {
    const machine = getMachine(c.db, c.user, params.id);
    await deleteMachine(c.db, c.session, c.user, params.id);
    // A deleted sandbox's relay stops, so its port stops listening (the port itself is kept: src/ades/t3/relay/hub.ts).
    if (machine.provider_sandbox_id !== null) for (const relay of c.relays.values()) await relay.stop(machine.provider_sandbox_id);
    return null;
  },

  "GET /providers": async (_i, c) => listConnections(c.db, c.user),
  "POST /providers": async ({ body }, c) => {
    const { provider: given, name, key: givenKey, fields } = body;
    const provider = Domain.provider.parse(given);
    const { keyFields } = sandboxNamed(provider);
    if (fields && !keyFields) throw new KeyRefusedError(`a ${provider} key is one value: send it as key`);
    const secrets = [givenKey ?? "", ...Object.values(fields ?? {})].filter(Boolean);
    let key: string;
    try {
      key = givenKey ?? composeKey(keyFields!, fields!);
      await c.probe(provider, key);
    } catch (err) {
      throw new KeyRefusedError(`the ${provider} key was refused: ${scrub(err instanceof Error ? err.message : String(err), secrets)}`);
    }
    return putConnection(c.db, c.user, provider, name, seal(c.session.secret, key));
  },
  "DELETE /providers/:id": async ({ params, query }, c) => {
    removeConnection(c.db, c.user, params.id, query.name);
    return null;
  },
  "GET /sandbox-providers": async () => configuredSandboxes().map((p) => ({ name: p.name, sizes: sizesView(p.limits.sizes), ...(p.keyFields && { keyFields: [...p.keyFields] }) })),

  // The registered agents, so clients list them instead of keeping their own copy: name, label, CLI binary, login provider and models.
  "GET /agents": async () => configuredAgents().map((a) => ({ name: a.name, label: a.label, binary: a.binary, provider: a.login.provider, apiKey: a.login.fromApiKey !== undefined, models: [...a.models] })),
  "GET /subscriptions": async (_i, c) => listSubscriptions(c.db, c.user),
  // The login file of an agent, which the person copies into their sandboxes (src/agents/login.ts). The token is never sent back.
  "POST /subscriptions": async ({ body }, c) => {
    const provider = Domain.modelProvider.parse(body.provider);
    const agent = agentForLogin(provider);
    if (!agent) throw new ConflictError(`no agent takes a ${provider} login`);
    agent.login.parse(body.credentials); // refused before anything is stored when it is not that agent's login
    const expiresAt = new Date(Date.now() + c.config.limits.loginDays * DAY_MS);
    connectSubscription(c.db, c.user, provider, seal(c.session.secret, body.credentials), expiresAt);
    // The new login reaches the ADEs on the user's running machines now, not at their next pairing (src/ades/logins.ts). In the background,
    // and only on sandboxes already running: connecting a login starts no machine.
    void keepRunningAdeLogins(c);
    return { provider, expires_at: expiresAt.toISOString() };
  },

  // starts an interactive agent session on a machine, and returns the command the CLI runs there.
  "POST /agent-session": async ({ body }, c) => {
    const { name, agent, model, repo, resume } = body;
    const options = { agent: agent === undefined ? undefined : Domain.agent.parse(agent), model, repo: repo === undefined ? undefined : Domain.repo.parse(repo), resume };
    const start = await startAgentSession(c.db, c.session, c.user, name, options);
    c.commands.set(start.session, start.command);
    return start;
  },
  // The ssh attach category (src/session/terminal.ts): the CLI sends its own public key, and gets credentials for it.
  "POST /agent-session/ssh": async ({ body }, c) => sshAttach(c.db, c.session, c.user, body.name, body.session, body.publicKey, c.sshSeconds, c.commands),
  // The session has ended: the login the agent may have refreshed in the sandbox is read back and stored.
  "POST /agent-session/end": async ({ body }, c) => {
    await endAgentSession(c.db, c.session, c.user, body.name, body.session);
    return null;
  },

  // A headless session, driven by the ACP adapter. A session is created per client session; each prompt is one turn; the events stream
  // resumes from `after`. A turn that is already running is a 409.
  "POST /agent-sessions": async ({ body }, c) => {
    const { machine, agent, repo, model, policy, bundle, base_sha, patch } = body;
    const source = bundle === undefined || base_sha === undefined ? undefined : { base_sha, bytes: Buffer.from(bundle, "base64") };
    const created = c.agent.create(c.user, machine, {
      agent: agent === undefined ? undefined : Domain.agent.parse(agent),
      repo: repo === undefined ? undefined : Domain.repo.parse(repo),
      model, policy: Domain.permission.parse(policy), bundle: source, patch: patch === undefined ? undefined : Buffer.from(patch, "base64"),
    });
    return { ...created, models: [...created.models] };
  },
  // ACP session/load: a session the server holds, with the model its next turn runs and the models its agent runs.
  "GET /agent-sessions/:id": async ({ params }, c) => {
    const session = c.agent.get(c.user, params.id);
    return { ...session, models: [...session.models] };
  },
  // ACP session/set_model: the model the session's next turn runs. An id its agent does not run is refused (422).
  "POST /agent-sessions/:id/model": async ({ params, body }, c) => {
    c.agent.setModel(c.user, params.id, body.model);
    return null;
  },
  "POST /agent-sessions/:id/turns": async ({ params, body }, c) => c.agent.startTurn(c.user, params.id, body.text),
  // The events as a stream of server-sent events. The stream ends when the client goes away: the request is aborted then (src/api/server.ts).
  "GET /agent-sessions/:id/events": async ({ params, query }, c) => {
    // The session and the turn are checked before the stream starts, so an unknown one is a 404 and not an empty stream.
    sessionById(c.db, c.user, params.id);
    if (query.turn !== undefined && turnById(c.db, c.user, query.turn).session !== params.id) throw new NotFoundError(`no turn ${query.turn} in this session`);
    const events = c.agent.events(c.user, params.id, query.after, () => c.request.signal.aborted, query.turn);
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const next = await events.next();
        if (next.done) return controller.close();
        const event = next.value;
        controller.enqueue(encoder.encode(`id: ${event.id}\nevent: ${event.kind}\ndata: ${JSON.stringify(event)}\n\n`));
      },
      async cancel() {
        await events.return(undefined);
      },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
  },
  // The client's answer to a tool call the hook holds. The request id is in the body: the router takes one id per path.
  "POST /agent-sessions/:id/approvals": async ({ params, body }, c) => {
    await c.agent.answer(c.user, params.id, body.request, body.decision);
    return null;
  },
  "POST /agent-sessions/:id/cancel": async ({ params }, c) => {
    await c.agent.cancel(c.user, params.id);
    return null;
  },
  "POST /agent-sessions/:id/end": async ({ params }, c) => {
    await c.agent.end(c.user, params.id);
    return null;
  },

  // The device side (docs/devices.md). The device's own token is checked before a device route runs (handle).
  "POST /device/poll": async (_i, c) => {
    if (c.device === null) throw new Error("device route reached without a device");
    return (await c.hub.poll(c.device, c.pollMs)) ?? null;
  },
  "POST /device/result": async ({ body }, c) => {
    if (c.device === null) throw new Error("device route reached without a device");
    if (!c.hub.report(c.device, body)) throw new NotFoundError("no command waits for this result");
    return null;
  },

  // ADEs (src/ades/registry.ts): each one's name, label and kind, and for a paired app its desktop version on this computer (null when none).
  "GET /ades": async (_i, c) => Promise.all(ADES.map((a) => adeView(a, c.config))),
  // Installs a service ADE on a machine at the desktop app's version, pairs it, and returns the pairing link once. Nothing stores the link.
  "POST /machines/:id/install-ade": async ({ params, body }, c) => ({ link: await adeLink(c, params.id, Domain.ade.parse(body.ade), true) }),
  // Creates a new pairing link for an ADE already on the machine. It never installs or restarts the ADE while it is busy.
  "POST /machines/:id/pair-ade": async ({ params, body }, c) => ({ link: await adeLink(c, params.id, Domain.ade.parse(body.ade), false) }),

  // A connection never shows its key. A sign-in shows the account it signed in as and when its token ends (the server renews it before then).
  "GET /connections": async (_i, c) => listToolConnections(c.db, c.user).map(({ details, ...row }) => {
    const signedInAs = forgeDetails(row.connector, details)?.app?.login;
    return { ...row, ...(signedInAs ? { signed_in_as: signedInAs } : {}) };
  }),
  // signIn names a way to connect with no key pasted; a GitHub App sign-in also says whether the server has the App's Client ID configured.
  // installed_on lists the accounts the App is installed on, read with the App's key when this server has it (absent otherwise).
  "GET /connectors": async (_i, c) => {
    const app = githubAppFromEnv(process.env, c.config.github);
    const installedOn = app ? await installedAccounts(app).catch(() => undefined) : undefined;
    return registry.flatMap((d) => d.connect === "none" ? [] : [{
      name: d.name, connect: d.connect, fields: d.fields, git: isGitProvider(d.name),
      ...(d.signIn ? { sign_in: { kind: d.signIn, app_client_id: c.config.github.appClientId ?? null, install_url: installPageUrl(c.config.github.appSlug), ...(installedOn ? { installed_on: installedOn } : {}) } } : {}),
    }]);
  },
  // A sign-in with no key pasted (src/connectors/github/sign-in.ts): the start gives the code the person types at GitHub; each poll asks
  // GitHub once whether they approved, and saves the connection when they did.
  "POST /connections/:id/sign-in": async ({ params, body }, c) => {
    const def = registry.find((d) => d.name === params.id && d.signIn === "github-app");
    if (!def) throw new NotFoundError(`no connector named ${params.id} signs in without a key`);
    return c.signIns.start(c.user, body);
  },
  "POST /connections/sign-ins/:id": async ({ params }, c) => {
    const answer = await c.signIns.poll(c.db, c.session.secret, c.user, params.id);
    // A forge sign-in reaches paired T3 agents now, not at the next session (src/ades/git.ts).
    if (answer.state === "connected") void keepRunningAdeLogins(c);
    return answer;
  },
  "POST /connections": async ({ body }, c) => {
    const { connector, ...fields } = body;
    const def = registry.find((d) => d.name === connector && d.connect === "secret");
    if (!def) throw new NotFoundError(`no connector named ${connector} takes a key`);
    return addSecret(c, def, fields);
  },
  "DELETE /connections/:id": async ({ params }, c) => {
    removeToolConnection(c.db, c.user, params.id);
    return null;
  },

  // Tools (Composio, src/composio/): a tool is a Composio toolkit slug. The CLI and the desktop app use these routes too. Enabling checks the slug with Composio.
  "GET /tools": async (_i, c) => enabledToolIds(c.db, c.user).map((tool) => ({ tool })),
  // The catalog is every toolkit Composio has; connected is the subset this person has connected, by slug. Both need Composio.
  "GET /tools/catalog": async (_i, c) => requireRouter(c).catalog(),
  "GET /tools/connected": async (_i, c) => (await requireRouter(c).connectedToolkits(ensureToolIdentity(c.db, c.user))).map((tool) => ({ tool })),
  "POST /tools/:id/enable": async ({ params }, c) => enableTool(c, toolSlug(params.id)),
  "DELETE /tools/:id": async ({ params }, c) => {
    const tool = toolSlug(params.id);
    setToolEnabled(c.db, c.user, tool, false);
    requestToolSync(c.db, c.user);
    return { tool, enabled: false };
  },
  "POST /tools/:id/connect": async ({ params }, c) => {
    const tool = toolSlug(params.id);
    const session = await requireRouter(c).create(ensureToolIdentity(c.db, c.user), { toolkits: [tool], mcp: false, directTools: false });
    return { url: await session.connectLink(tool) };
  },
};

/** A provider's sizes as the contract names them: a copy of the ranges, so the reply holds no reference into the config. */
function sizesView(sizes: (typeof configuredSandboxes extends () => (infer P)[] ? P : never)["limits"]["sizes"]): z.output<typeof providers.SandboxSizes> {
  if ("pairs" in sizes) return { pairs: sizes.pairs.map(([cpu, memory]) => [cpu, memory] as [number, number]) };
  if ("fixed" in sizes) return { fixed: true };
  return { cpu: [sizes.cpu[0], sizes.cpu[1]], memory: [sizes.memory[0], sizes.memory[1]] };
}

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
  if (def.kind === "terminal") return { name: def.name, label: def.label, kind: def.kind } as const;
  return { name: def.name, label: def.label, kind: def.kind, removeFrom: def.removeFrom, scheme: def.scheme, pasteInto: def.pasteInto ?? null, desktop: await def.desktopVersion(settingsOf(def, cfg)) } as const;
}

/**
 * An ADE install or pairing in progress, or the last one that failed, per machine and ADE (key: `machineId:ade`). It lives in memory and
 * GET /machines returns it, so a refreshed desktop app shows an install still running instead of offering another one.
 */
const adeWork = new Map<string, { state: "installing" | "failed"; error?: string; since: string }>();

/** Installs (or only pairs) a paired ADE on the machine named in the path, and records the pairing. The link goes back to the caller only. */
async function adeLink(c: Ctx, machineName: string, ade: string, install: boolean): Promise<string> {
  const machine = getMachine(c.db, c.user, machineName);
  const key = `${machine.id}:${ade}`;
  if (adeWork.get(key)?.state === "installing") throw new ConflictError(`${ade} is already being installed on ${machine.name}`);
  adeWork.set(key, { state: "installing", since: new Date().toISOString() });
  try {
    // Held while it pairs, so the idle check does not pause the machine under it (src/session/hold.ts).
    const link = await holdMachine(machine.id, () => adeLinkHeld(c, machineName, ade, install));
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

async function adeLinkHeld(c: Ctx, machineName: string, ade: string, install: boolean): Promise<string> {
  const def = pairAdeNamed(ade);
  const machine = getMachine(c.db, c.user, machineName);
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

/** A device is a machine whose computer runs the daemon. Its token is returned here once; only its hash is stored. */
function deviceMachine(c: Ctx, name: string) {
  const token = newDeviceToken();
  const machine = createDeviceMachine(c.db, c.user, name, hashToken(token));
  return { ...machineView(machine), token };
}

/** A tool's slug from the path: well formed, and not a git forge (those connect in the repositories view). */
function toolSlug(id: string): string {
  const slug = Domain.tool.parse(id);
  if (isGitProvider(slug)) throw new ConflictError(`${slug} is a git forge: connect it in the repositories, not as a tool`);
  return slug;
}

/** A machine's tool sync as the Machines view shows it: when it last synced, what it could not do, and what it did not try (src/composio/sweep.ts). */
function toolSyncView(db: Db, user: string, machine: string) {
  const sync = toolSyncOf(db, user, machine);
  return { synced_at: sync.syncedAt, error: sync.error, note: sync.note, next_at: sync.nextAt, failures: sync.failures, due: sync.due };
}

/** The Composio router, or a conflict that says the control plane has no key for it. */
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
function addSecret(c: Ctx, def: Definition, fields: Record<string, unknown>) {
  const hooks = def.hooks(envOf(def, c.env));
  let saved: { id: string; connector: string; account?: string; host?: string };
  if (hooks.directStore) {
    const key = z.string().min(1).parse(fields.key);
    const made = hooks.directStore({ ...fields, key });
    const id = saveToolConnection(c.db, c.user, {
      connector: def.name, account: made.account, sealed: seal(c.session.secret, made.plain), details: made.details,
    });
    saved = { id, connector: def.name, account: made.account, host: made.account || undefined };
  } else {
    const { key } = z.strictObject({ key: z.string().min(1) }).parse(fields);
    const id = saveToolConnection(c.db, c.user, { connector: def.name, account: "", sealed: seal(c.session.secret, key) });
    saved = { id, connector: def.name };
  }
  // A forge token reaches paired T3 agents now, not at the next session (src/ades/git.ts).
  if (isGitProvider(def.name)) void keepRunningAdeLogins(c);
  return saved;
}

/** A refused provider key: the message is the provider's, with the key removed from it. */
class KeyRefusedError extends Error {}

function statusOf(err: unknown): number {
  if (err instanceof z.ZodError || err instanceof SyntaxError) return 400;
  if (err instanceof NotFoundError) return 404;
  if (err instanceof ConflictError) return 409;
  if (err instanceof KeyRefusedError || err instanceof ModelRefusedError || err instanceof SignInRefusedError) return 422;
  if (err instanceof SandboxGoneError) return 410;
  return 500;
}

const ApiTokenAdd = z.strictObject({ name: z.string().trim().min(1).max(60) });

/**
 * The API's tokens, on the local host: `GET /tokens`, `POST /tokens` and `DELETE /tokens/:name`. They are not in the contract (the Worker has its
 * own, cloud/src/tokens.ts). Names, and when each was made, used and revoked; a value is shown once, when it is made, and never again.
 */
async function tokensRoute(db: Db, user: string, request: Request, url: URL): Promise<Response> {
  const parts = url.pathname.split("/");
  if (parts.length === 2 && request.method === "GET") return Response.json(listApiTokens(db, user));
  if (parts.length === 2 && request.method === "POST") {
    const { name } = ApiTokenAdd.parse(await request.json().catch(() => undefined));
    const token = newApiToken();
    createApiToken(db, user, name, hashToken(token));
    return Response.json({ name, token }, { status: 201 });
  }
  if (parts.length === 3 && request.method === "DELETE") {
    revokeApiToken(db, user, decodeURIComponent(parts[2]!));
    return new Response(null, { status: 204 });
  }
  return Response.json({ error: "not found" }, { status: 404 });
}

/** An error as its response. A cause the server names keeps its status and cause, so each client shows the one text for it. */
function failure(err: unknown): Response {
  const named = err instanceof ProviderTimeoutError ? new CauseError(Cause.enum.provider_down, err.message) : err;
  if (named instanceof CauseError) return Response.json({ error: named.message, cause: named.cause, agent: named.agent }, { status: named.status });
  const status = statusOf(err);
  if (status === 500) console.error(err);
  return Response.json(err instanceof z.ZodError ? { error: "invalid request", issues: err.issues }
    : { error: status === 500 ? "internal error" : (err as Error).message }, { status });
}

export interface ApiDeps {
  config: Config;
  secret: Buffer;
  probe?: Probe;
  router?: ToolRouter | null;
  sandbox?: Adapters["sandbox"];
  hub?: DeviceHub;
  relays?: Map<string, AdeRelay>;
  signIns?: DeviceSignIns;
}

export interface Api {
  /** One request, end to end: the token check, the route, its handler. Never throws: an error is answered with its status. */
  handle(request: Request): Promise<Response>;
  /** Whether a bearer token is one of the API's working tokens, the config's included. The terminal's upgrade (src/api/server.ts) checks the same. */
  allows(bearer: string): boolean;
  /** The local user, the session dependencies, and the start command of each session this process started. */
  user: string;
  session: SessionDeps;
  commands: Map<string, string>;
  /** The agent pump. The Node server starts it at boot (`agent.resume()`, done here). */
  agent: Agent;
}

/** The API over one database: the local user's, with its tokens. The server (src/api/server.ts) adapts it to a host. */
export function createApi(db: Db, { config, secret, probe = checkKey, router = null, sandbox = sandboxAdapters(config), hub = new DeviceHub(), relays = relayHubsOf(config, secret), signIns = new DeviceSignIns() }: ApiDeps): Api {
  checkNames(config);
  setRuntimeConfig(config);
  const user = init(db);
  // The config's token is one of the API's tokens, kept as its hash. A token revoked since stays revoked; a new one in config.json replaces it.
  if (config.token) ensureApiToken(db, user, hashToken(config.token));
  const session: SessionDeps = {
    secret, tools: { env: config.connectors, router, composio: config.composio }, sandbox, defaultAgent: config.defaultAgent ?? DEFAULT_AGENT, buildLock: memoryBuildLock(),
    sleepRelays: (sandboxId) => {
      for (const relay of relays.values()) relay.sleep(sandboxId);
    },
    machineSyncMs: config.timeouts.machineSyncSeconds * 1000,
  };
  const commands = new Map<string, string>();
  const agent = createAgent({
    db, session, timing: {
      pollMs: config.timeouts.turnPollMs, pollMaxMs: config.timeouts.turnPollMaxMs, pollGrowth: config.timeouts.turnPollGrowth,
      providerRetries: config.timeouts.turnProviderRetries, streamMs: config.timeouts.eventStreamMs, approvalSeconds: config.timeouts.approvalSeconds,
      approvalGraceSeconds: config.timeouts.approvalGraceSeconds,
    },
  });
  // A turn left running by a restart goes on now, not when a client next opens its stream.
  agent.resume();
  const sshSeconds = config.timeouts.sshCertificateSeconds;
  const pollMs = config.timeouts.devicePollSeconds * 1000;

  return {
    user, session, commands, agent,
    allows: (bearer) => apiTokenUser(db, hashToken(bearer)) === user,
    async handle(request) {
      try {
        const url = new URL(request.url);
        const bearer = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
        // A device call carries the device's own token; every other call carries one of the API's tokens.
        const device = url.pathname.startsWith("/device/") ? deviceByToken(db, hashToken(bearer)) : null;
        const allowed = url.pathname.startsWith("/device/") ? device !== null : apiTokenUser(db, hashToken(bearer)) === user;
        if (!allowed) return new Response(null, { status: 401 });
        if (url.pathname === "/tokens" || url.pathname.startsWith("/tokens/")) return await tokensRoute(db, user, request, url);

        const matched = routeKey(request.method, url.pathname);
        if (matched === null) return Response.json({ error: "not found" }, { status: 404 });
        if (matched === "method-not-allowed") return Response.json({ error: "not found" }, { status: 404 });

        const input = await requestInput(matched.key, matched.params, url, request);
        const handler = routes[matched.key] as (i: unknown, c: Ctx) => Promise<unknown>;
        const reply = await handler(input, {
          db, user, probe, env: config.connectors, session, config, request,
          commands, sshSeconds, device: device?.id ?? null, hub, pollMs, agent, relays, signIns,
        });
        return respond(matched.key, reply as Reply<typeof matched.key>);
      } catch (err) {
        return failure(err);
      }
    },
  };
}

/** The config's provider and agent names must be registered ones, so a typo stops the server instead of being ignored. */
function checkNames(config: Config): void {
  const unknown = [
    ...Object.keys(config.sandbox.sizes), ...Object.keys(config.sandbox.defaultSizes),
  ].filter((name) => !SandboxProviderName.safeParse(name).success).map((name) => `sandbox provider ${name}`);
  const agents = [...Object.keys(config.agents), ...(config.defaultAgent ? [config.defaultAgent] : [])];
  unknown.push(...agents.filter((name) => !AgentChoice.safeParse(name).success).map((name) => `agent ${name}`));
  if (unknown.length > 0) throw new Error(`config.json names no such ${unknown.join(", ")}`);
  dockerfileText(config.image.args); // throws on an ARG image/Dockerfile does not declare
}
