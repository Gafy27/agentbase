// InstaBox, the Worker's driver (P7.1), over its SDK. Pause is called suspend and keeps memory and processes. The public API fixes the size
// and refuses others, so a machine gets the provider's own. Auto-suspend is left at InstaBox's default: the free plan cannot change it, and
// it pauses a sandbox after 30 idle minutes. The agentbase base snapshot is built from the recipe on the first connection that needs it, in
// a builder sandbox deleted afterwards. Headless: no terminal, so a session runs by turns.
import type { Sandbox as InstaboxSandbox } from "@insforge/instabox-sdk";
import { InstaboxSettings } from "../../src/sandbox/instabox/settings.ts";
import { memoryBuildLock, parseRecipe } from "../../src/sandbox/image.ts";
import { backgroundCommand, buildAgentbaseImage, parsePid, statusOf, TIMING, within } from "./sdk-common";
import DOCKERFILE from "./image.generated.ts";
import type { CheckOutcome, ListedState, SandboxDriver } from "./e2b";

const settings = InstaboxSettings.parse({});
const sdk = () => import("@insforge/instabox-sdk");

/** The state a listing reports for each sandbox state. A sandbox between states (starting, suspending) reports none. */
const LISTED: Record<string, ListedState | undefined> = { running: "running", suspended: "paused", stopped: "paused" };

const RECIPE = parseRecipe(DOCKERFILE);
const BUILDS = memoryBuildLock();

/** A sandbox handle for `id`. Resuming connects to a paused sandbox and starts it. */
async function attach(apiKey: string, id: string, resume: boolean): Promise<InstaboxSandbox> {
  const { Sandbox } = await sdk();
  return Sandbox.connect(id, { apiKey, resume });
}

/** Whether the base snapshot `name` exists. */
async function hasImage(apiKey: string, name: string): Promise<boolean> {
  const { Sandbox } = await sdk();
  return (await Sandbox.listSnapshots({ apiKey })).some((snapshot) => snapshot.name === name);
}

/** Builds the base snapshot `name`: the recipe's steps run in a builder sandbox, which is saved and then deleted, saved or not. */
async function buildImage(apiKey: string, name: string, steps: string[], log: (line: string) => void): Promise<void> {
  const { Sandbox } = await sdk();
  // archiveMs stops a builder whose worker died, so it is not left running for good.
  const box = await Sandbox.create(settings.template, { apiKey, archiveMs: TIMING.build });
  try {
    for (const step of steps) {
      log(`$ ${step}`);
      await box.commands.run(step, { timeoutMs: TIMING.step });
    }
    await box.stop(); // a stopped sandbox has no process writing to its disk while it is saved
    if (await hasImage(apiKey, name)) return;
    // The installs are on the root disk; /data is per sandbox, so only the root disk is saved.
    await box.createSnapshot({ name, description: "agentbase base image", rootOnly: true });
  } finally {
    await Sandbox.kill(box.sandboxId, { apiKey });
  }
}

/** The agentbase snapshot's name, built on the account first when it does not exist yet. */
async function agentbaseImage(apiKey: string): Promise<string> {
  return buildAgentbaseImage(
    RECIPE,
    { hasImage: (name) => hasImage(apiKey, name), buildImage: (name, steps, log) => buildImage(apiKey, name, steps, log) },
    BUILDS,
  );
}

/** The driver the Worker calls for an InstaBox sandbox. Each call takes the key the Worker opened from the vault. */
export const instabox: SandboxDriver = {
  supervisor: "systemd",
  timeout: { min: 5, max: 30 },
  sizes: { fixed: true },
  async check(apiKey): Promise<CheckOutcome> {
    try {
      const { Sandbox } = await sdk();
      await within(TIMING.call, "the key check", Sandbox.list({ apiKey }));
      return "ok";
    } catch (err) {
      const status = statusOf(err);
      return status === 401 || status === 403 ? "refused" : "unavailable";
    }
  },
  async create(apiKey, { image, metadata }) {
    const { Sandbox } = await sdk();
    const box = await Sandbox.create(image ?? (await agentbaseImage(apiKey)), { apiKey, metadata });
    return box.sandboxId;
  },
  async pause(apiKey, id) {
    await within(TIMING.call, `sandbox ${id} suspend`, (await attach(apiKey, id, false)).pause());
  },
  async resume(apiKey, id) {
    await within(TIMING.call, `sandbox ${id} resume`, attach(apiKey, id, true));
  },
  async destroy(apiKey, id) {
    const { Sandbox } = await sdk();
    try {
      await Sandbox.kill(id, { apiKey });
    } catch (err) {
      if (statusOf(err) !== 404) throw err; // already gone counts as destroyed
    }
  },
  async list(apiKey) {
    const { Sandbox } = await sdk();
    const boxes = await within(TIMING.call, "the listing", Sandbox.list({ apiKey }));
    return boxes.flatMap((box) => {
      const state = LISTED[box.state];
      return state === undefined ? [] : [{ id: box.sandboxId, state, metadata: box.metadata ?? {} }];
    });
  },
  async run(apiKey, id, command) {
    // The output is streamed, so the whole of it comes back past the 1 MiB cap a buffered result has.
    let out = "";
    const result = await (await attach(apiKey, id, false)).commands.run(command, {
      timeoutMs: TIMING.call,
      onStdout: (chunk) => void (out += chunk),
    });
    if (result.timedOut) throw new Error(`the command in sandbox ${id} ran past ${TIMING.call / 1000}s`);
    if (result.exitCode !== 0) throw new Error(`exit ${result.exitCode}: ${result.stderr}`);
    return out;
  },
  async start(apiKey, id, command) {
    const out = await (await attach(apiKey, id, false)).commands.run(backgroundCommand(command), { timeoutMs: TIMING.call });
    return parsePid(out.stdout);
  },
  async publishPort(apiKey, id, port) {
    // Public, as InstaBox publishes it for any port: the port's own protocol is what checks a caller.
    const published = await (await attach(apiKey, id, false)).ports.publish(port, { access: "public" });
    return published.url;
  },
  isGone: (err) => statusOf(err) === 404,
};
