// Service ADEs on the Worker: GET /ades, and install and pair a paired app on a machine (the local server's routes, src/api/routes.ts). The
// flows (installService, pairService in src/ades/core.ts) are the same code the local server runs; this file supplies their sandbox calls
// (adeOpsOf: a provider's port publish and root step live in its driver), the settings (no config file here: the definition's defaults), and
// the record of each pairing. The Worker pairs by its published URL only: a relay (src/ades/t3/relay) is the local server's.
//
// The agents' logins and the git credentials are put on a machine's sandbox before its ADE is installed or paired (adeLink), and again when a
// login or a git connection is saved (keepRunningAdeCredentials), as the local server does (src/ades/logins.ts, src/ades/git.ts). The shared
// login sync is src/ades/login-sync.ts. The git setup is the one a session's turn uses (git.ts gitScript), so the ADE's T3 reads the same
// helper and the user's gitconfig.
import type { AdeBody, Ade } from "../../src/contract/ades.ts";
import {
  AdeBusyError, installService, namedSettings, pairService, ServiceAdeSettingsSchema, type ServiceAdeDef,
} from "../../src/ades/core.ts";
import { ADE_CATALOG } from "../../src/ades/catalog.ts";
import { LOGIN_AGENTS } from "../../src/agents/login-shapes.ts";
import { keepLogins, type AdeLoginStore } from "../../src/ades/login-sync.ts";
import { CauseError } from "../../src/agent/failures.ts";
import type { AdeOps } from "../../src/ades/ops.ts";
import { PortAddress } from "../../src/sandbox/port.ts";
import { asRoot } from "../../src/sandbox/shell.ts";
import { waitFor } from "../../src/sandbox/wait.ts";
import { adeWork } from "./ade-work";
import { CLOUD_PROVIDERS } from "./drivers";
import type { SandboxDriver } from "./e2b";
import { HttpError } from "./http";
import { machineOf, ensureRunning, pairedAdesOf, requireKey, resumeSandbox } from "./machines";
import type { RouteContext, UserStub } from "./access";
import type { Env } from "./env";
import { keyringOf, loadSettings } from "./settings";
import { gitBindingOf, gitScript, type GitConnectionRow } from "./git";
import { openColumn, sealColumn } from "./vault";

/** How long a wait for a published URL lasts, and how often it is asked (src/sandbox/adapter.ts awaitReachable). */
export interface AdeWait {
  timeoutMs: number;
  pollMs: number;
}

/**
 * The flow calls for one machine's sandbox. Every call goes to the provider with the key and the machine's idle timeout, so a call keeps the
 * sandbox alive for as long as the timeout runs. publishPort is absent for a provider that cannot publish one: the flow then refuses by name.
 */
export function adeOpsOf(driver: SandboxDriver, apiKey: string, timeoutMinutes: number, wait: AdeWait): AdeOps {
  const publishPort = driver.publishPort;
  return {
    resume: (id) => resumeSandbox(driver, apiKey, id, timeoutMinutes),
    run: (id, command) => driver.run(apiKey, id, command, timeoutMinutes),
    runAsRoot: (id, command) => driver.run(apiKey, id, asRoot(command), timeoutMinutes),
    ...(publishPort && {
      publishPort: async (id: string, port: number) => PortAddress.parse({ url: await publishPort.call(driver, apiKey, id, port, timeoutMinutes), port }),
    }),
    // Any HTTP answer counts: the proxy has a route once the service is reachable. Only a network failure keeps waiting.
    awaitReachable: (url) =>
      waitFor(`${url} to answer`, async () => {
        try {
          await fetch(url, { signal: AbortSignal.timeout(wait.timeoutMs) });
          return true;
        } catch {
          return undefined;
        }
      }, wait).then(() => undefined),
  };
}

/**
 * GET /ades: every ADE, as the local server lists it. The desktop version of a paired app is the version on the user's computer, which the
 * cloud cannot see, so it is null here; the desktop app reads its own from its local server and sends it with an install.
 */
export async function listAdes(): Promise<Ade[]> {
  return ADE_CATALOG.map((def): Ade => {
    if (def.kind === "terminal") return { name: def.name, label: def.label, kind: "terminal" };
    return { name: def.name, label: def.label, kind: "pair", removeFrom: def.removeFrom, scheme: def.scheme, desktop: null, pasteInto: def.pasteInto ?? null };
  });
}

/** POST /machines/:id/install-ade: installs the desktop app's version of the ADE, then pairs. */
export async function installAde({ params, body }: { params: { id: string }; body: AdeBody }, ctx: RouteContext) {
  return { link: await adeLink(ctx, params.id, body, true) };
}

/** POST /machines/:id/pair-ade: a new pairing link for an ADE already on the machine. */
export async function pairAde({ params, body }: { params: { id: string }; body: AdeBody }, ctx: RouteContext) {
  return { link: await adeLink(ctx, params.id, body, false) };
}

/** The paired app named, from the catalog. A name that is not one is a 404, as an unknown machine is. */
function pairedAppNamed(name: string): ServiceAdeDef {
  const def = ADE_CATALOG.find((d) => d.kind === "pair" && d.name === name);
  if (def === undefined || def.kind !== "pair") throw new HttpError(404, "not found");
  return def;
}

/**
 * Installs (or only pairs) a paired ADE on the machine, and records the pairing. The link goes back to the caller only, never stored. A failure
 * is kept on the machine's work (GET /machines shows its text), and answers with it.
 */
async function adeLink(ctx: RouteContext, name: string, body: AdeBody, install: boolean): Promise<string> {
  const def = pairedAppNamed(body.ade);
  const { user, userId, row } = await machineOf(ctx, name);
  if (body.desktop === undefined) throw new HttpError(409, `${def.label} needs the version of its desktop app: the desktop app sends it`);
  const driver = CLOUD_PROVIDERS[row.provider];
  if (!driver.publishPort) throw new HttpError(409, `${row.provider} cannot publish a port, so ${def.label} cannot be paired there`);
  const key = `${row.id}:${def.name}`;
  if (adeWork.get(key)?.state === "installing") throw new HttpError(409, `${def.name} is already being installed on ${name}`);
  adeWork.set(key, { state: "installing", since: new Date().toISOString() });
  try {
    const running = await ensureRunning(ctx.env, user, userId, row);
    const apiKey = await requireKey(ctx.env, user, userId, running);
    const { ADE_INSTALL_MINUTES: minutes, ADE_POLL_MS: pollMs } = loadSettings(ctx.env);
    const wait = { timeoutMs: minutes * 60_000, pollMs };
    const input = {
      ops: adeOpsOf(driver, apiKey, running.timeout_minutes, wait),
      provider: running.provider,
      supervisor: driver.supervisor,
      id: running.provider_sandbox_id!,
      def,
      // The pairing label is the machine's name, so the app shows each machine under its own name (as the local server does).
      svc: { ...namedSettings(def, ServiceAdeSettingsSchema.parse(def.defaults)), pairLabel: running.name },
      desktop: body.desktop,
      wait,
    };
    // The agents the ADE starts are signed in with the user's stored logins, and reach git with the user's connections, before the ADE
    // (re)starts and checks them. Best-effort: a failure is logged and the pairing goes on, and the next session, turn or pairing syncs again.
    await keepAdeCredentialsOn(ctx.env, user, userId, running.name, (command) => input.ops.run(input.id, command));
    const link = install ? await installService(input) : await pairService(input);
    await user.markPaired(userId, running.id, def.name);
    adeWork.delete(key);
    return link;
  } catch (err) {
    adeWork.set(key, { state: "failed", error: failureText(err), since: new Date().toISOString() });
    if (err instanceof AdeBusyError) throw new HttpError(409, err.message);
    if (err instanceof CauseError) throw new HttpError(err.status, err.message, { cause: err.cause });
    throw new HttpError(502, failureText(err));
  }
}

/** The message of a failed install, with the command's stderr when there is one: a bare "exit status 1" says nothing. */
function failureText(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const stderr = (err as { result?: { stderr?: unknown } } | null)?.result?.stderr;
  if (typeof stderr !== "string" || stderr.trim() === "") return message;
  return `${message}: ${stderr.trim()}`.slice(0, 4000);
}

/**
 * The login store over the User object: a login is the sealed subscription of its provider (user.subscriptionSealed), opened with the keyring,
 * and a refresh is stored by the User object's compare-and-swap (replaceSubscription), sealed with the keyring's active key.
 */
function loginStoreOf(env: Env, user: UserStub, userId: string): AdeLoginStore {
  const keyring = keyringOf(env);
  return {
    async read(provider) {
      const stored = await user.subscriptionSealed(userId, provider);
      return stored === null ? null : { plain: openColumn(keyring, stored.sealed, stored.key_id), expected: stored.sealed };
    },
    replace(provider, expected, text) {
      return user.replaceSubscription(userId, provider, expected, sealColumn(keyring, text));
    },
  };
}

/**
 * Puts the user's git credentials on one machine's sandbox: the helper, one owner-only cache file per connection, and git's per-host config
 * (git.ts gitScript). A machine with no git connection is left as it is. It never throws: the log names the machine and the error's message,
 * which holds no token.
 */
async function keepGitOn(env: Env, user: UserStub, userId: string, machineName: string, run: (command: string) => Promise<string>): Promise<void> {
  try {
    const keyring = keyringOf(env);
    const bindings = (await user.gitConnections(userId)).flatMap((connection: GitConnectionRow) => {
      const binding = gitBindingOf(connection, keyring);
      return binding ? [binding] : [];
    });
    const script = gitScript(bindings);
    if (script !== null) await run(script);
  } catch (err) {
    console.error(`machine ${machineName}: ADE git credentials not synced: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Puts the agents' logins and the git credentials on one machine's sandbox, as the local server's keepAdeLogins does (src/ades/logins.ts).
 * Never throws: each part logs its own failure.
 */
async function keepAdeCredentialsOn(env: Env, user: UserStub, userId: string, machineName: string, run: (command: string) => Promise<string>): Promise<void> {
  await keepLogins(loginStoreOf(env, user, userId), machineName, run, LOGIN_AGENTS);
  await keepGitOn(env, user, userId, machineName, run);
}

/**
 * Syncs the agents' logins and git credentials on each of the user's running machines that has a paired ADE, after a login or a git connection
 * is saved (the local server's keepRunningAdeLogins). It never throws: a machine whose sync cannot start is logged by name, and the others go on.
 */
export async function keepRunningAdeCredentials(env: Env, user: UserStub, userId: string): Promise<void> {
  const machines = (await user.listMachines(userId)).filter((row) => row.state === "running" && row.provider_sandbox_id !== null && pairedAdesOf(row.paired_ades).length > 0);
  await Promise.all(machines.map(async (row) => {
    try {
      const apiKey = await requireKey(env, user, userId, row);
      await keepAdeCredentialsOn(env, user, userId, row.name, (command) => CLOUD_PROVIDERS[row.provider].run(apiKey, row.provider_sandbox_id!, command, row.timeout_minutes));
    } catch (err) {
      console.error(`machine ${row.name}: ADE agent logins and git credentials not synced: ${err instanceof Error ? err.message : String(err)}`);
    }
  }));
}
