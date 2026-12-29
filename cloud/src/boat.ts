// Boat (https://boat.dev), the Worker's driver (P7.1), over its SDK. A sandbox is an Ubuntu VM with systemd, whose default user has
// passwordless sudo. Stop archives it: its disk is kept and its processes are not, so a resume starts the service loops again
// (dropsProcesses). The agentbase image is a saved snapshot built from the recipe on the first connection that needs it, in a builder
// sandbox deleted afterwards. The Worker never opens ssh. Headless: no terminal, so a session runs by turns.
import type { BoatApi, CommandResponse } from "@boatdev/sdk";
import { BoatSettings } from "../../src/sandbox/boat/settings.ts";
import { memoryBuildLock, parseRecipe } from "../../src/sandbox/image.ts";
import { typeOf } from "../../src/sandbox/boat/sizes.ts";
import { SANDBOX_SIZES } from "../../src/sandbox/sizes.ts";
import { waitFor } from "../../src/sandbox/wait.ts";
import { backgroundCommand, buildAgentbaseImage, parsePid, statusOf, TIMING, within } from "./sdk-common";
import DOCKERFILE from "./image.generated.ts";
import type { CheckOutcome, ListedState, SandboxDriver } from "./e2b";

const settings = BoatSettings.parse({});
const sdk = () => import("@boatdev/sdk");

/** The state a listing reports for each sandbox state. A sandbox between states (provisioning, archiving) reports none. */
const LISTED: Record<string, ListedState | undefined> = { ready: "running", idle: "running", running: "running", archived: "paused" };

const RECIPE = parseRecipe(DOCKERFILE);
const BUILDS = memoryBuildLock();

async function client(apiKey: string): Promise<BoatApi> {
  const { BoatApi, Configuration } = await sdk();
  return new BoatApi(new Configuration({ basePath: settings.api, accessToken: apiKey }));
}

/** Waits until the sandbox is ready. Not the SDK's own wait, which fails on a sandbox still archived just after a resume was asked for. */
const ready = (api: BoatApi, id: string) =>
  waitFor(`boat sandbox ${id} to be ready`, async () => {
    const { sandbox } = await within(TIMING.call, `sandbox ${id}`, api.get({ sandboxId: id }));
    if (sandbox.state === "error" || sandbox.state === "cancelled") throw new Error(`boat sandbox ${id} is ${sandbox.state}: ${sandbox.error ?? ""}`);
    return LISTED[sandbox.state] === "running" ? true : undefined;
  }, { timeoutMs: TIMING.call, pollMs: TIMING.poll });

/** One command run to completion, as the sandbox's own user. Boat ends it at `seconds`, which its own limit caps. */
async function run(api: BoatApi, id: string, command: string, seconds: number): Promise<string> {
  const { execCommand } = await sdk();
  const result = await execCommand(api, id, command, undefined, Math.min(seconds, settings.maxCommandSeconds));
  if (!("stdout" in result)) throw new Error(`boat started the command in sandbox ${id} in the background`);
  const { stdout, stderr, exitCode, timedOut, stdoutTruncated, stderrTruncated } = result as CommandResponse;
  if (timedOut) throw new Error(`the command in sandbox ${id} ran past ${seconds}s`);
  if (exitCode !== 0) throw new Error(`exit ${exitCode}: ${stderr}`);
  // A cut output would read as a whole one, so it is an error rather than a short log.
  if (stdoutTruncated || stderrTruncated) throw new Error(`boat cut the output of the command in sandbox ${id}`);
  return stdout;
}

/** The saved snapshot `name`, or undefined when Boat has none of that name. */
async function savedSnapshot(api: BoatApi, name: string) {
  try {
    return (await api.getSavedSnapshot({ name })).snapshot;
  } catch (err) {
    if (statusOf(err) === 404) return undefined;
    throw err;
  }
}

/** Builds the saved snapshot `name`: the recipe's steps run in a builder sandbox, which is saved and then deleted, saved or not. */
async function buildImage(api: BoatApi, name: string, steps: string[], log: (line: string) => void): Promise<void> {
  // ttlSeconds archives a builder whose worker died, so it is not left running for good.
  const { sandbox } = await api.create({ createSandboxRequest: { ttlSeconds: TIMING.build / 1000 } });
  try {
    await ready(api, sandbox.id);
    for (const step of steps) {
      log(`$ ${step}`);
      await run(api, sandbox.id, step, TIMING.step / 1000);
    }
    if ((await savedSnapshot(api, name))?.status === "ready") return;
    await api.saveSavedSnapshot({ savedSnapshotSaveRequest: { sandboxId: sandbox.id, name } });
    await waitFor(`the boat snapshot ${name}`, async () => {
      const snapshot = await savedSnapshot(api, name);
      if (snapshot?.status === "failed") throw new Error(`the boat snapshot ${name} failed: ${snapshot.error ?? ""}`);
      return snapshot?.status === "ready" ? true : undefined;
    }, { timeoutMs: TIMING.build, pollMs: TIMING.buildPoll });
  } finally {
    await api.deleteSandbox({ sandboxId: sandbox.id, xAsciiConfirmDelete: sandbox.id });
  }
}

/** The agentbase snapshot's name, built on the account first when it does not exist yet. */
async function agentbaseImage(apiKey: string): Promise<string> {
  const api = await client(apiKey);
  return buildAgentbaseImage(
    RECIPE,
    {
      hasImage: async (name) => (await savedSnapshot(api, name))?.status === "ready",
      buildImage: (name, steps, log) => buildImage(api, name, steps, log),
    },
    BUILDS,
  );
}

/** The driver the Worker calls for a Boat sandbox. Each call takes the key the Worker opened from the vault. */
export const boat: SandboxDriver = {
  supervisor: "systemd",
  timeout: { min: 1, max: null },
  sizes: { fixed: true },
  dropsProcesses: true,
  async check(apiKey): Promise<CheckOutcome> {
    try {
      await within(TIMING.call, "the key check", (await client(apiKey)).sandboxes({ limit: 1 }));
      return "ok";
    } catch (err) {
      const status = statusOf(err);
      return status === 401 || status === 403 ? "refused" : "unavailable";
    }
  },
  async create(apiKey, { image, size, metadata }) {
    const api = await client(apiKey);
    const type = size.cpu !== null && size.memory_gib !== null ? typeOf(size.cpu, size.memory_gib) : undefined;
    const { sandbox } = await api.create({ createSandboxRequest: { from: image ?? (await agentbaseImage(apiKey)), labels: metadata, ...(type && { type }) } });
    await ready(api, sandbox.id);
    return sandbox.id;
  },
  async pause(apiKey, id) {
    await within(TIMING.call, `sandbox ${id} stop`, (await client(apiKey)).stop({ sandboxId: id }));
  },
  async resume(apiKey, id) {
    const api = await client(apiKey);
    const { sandbox } = await within(TIMING.call, `sandbox ${id}`, api.get({ sandboxId: id }));
    if (sandbox.state === "archived" || sandbox.state === "archiving") await api.resume({ sandboxId: id });
    await ready(api, id);
  },
  async destroy(apiKey, id) {
    try {
      await (await client(apiKey)).deleteSandbox({ sandboxId: id, xAsciiConfirmDelete: id });
    } catch (err) {
      if (statusOf(err) !== 404) throw err; // already gone counts as destroyed
    }
  },
  async list(apiKey) {
    const api = await client(apiKey);
    const all: { id: string; state?: string; labels?: Record<string, string> }[] = [];
    for (let cursor: string | null | undefined; ; ) {
      const page = await within(TIMING.call, "the listing", api.sandboxes({ ...(cursor && { cursor }) }));
      all.push(...page.sandboxes);
      cursor = page.pageInfo?.nextCursor;
      if (!page.pageInfo?.hasMore || !cursor) break;
    }
    return all.flatMap((sandbox) => {
      const state = LISTED[sandbox.state ?? ""];
      return state === undefined ? [] : [{ id: sandbox.id, state, metadata: sandbox.labels ?? {} }];
    });
  },
  run: async (apiKey, id, command) => run(await client(apiKey), id, command, TIMING.call / 1000),
  async start(apiKey, id, command) {
    return parsePid(await run(await client(apiKey), id, backgroundCommand(command), TIMING.call / 1000));
  },
  async publishPort(apiKey, id, port) {
    // Public, as the other providers publish a port: the port's own protocol is what checks a caller.
    const { url } = await (await client(apiKey)).hostPort({ sandboxId: id, hostPortRequest: { port, _public: true } });
    if (url === undefined) throw new Error(`boat made no address for port ${port} of sandbox ${id}`);
    return url;
  },
  isGone: (err) => statusOf(err) === 404,
};
