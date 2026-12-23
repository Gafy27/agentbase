// Daytona, the Worker's driver (P7.1), over its SDK. A sandbox starts from a snapshot. Stop keeps its files and drops its processes, so a
// resume starts the service loops again (dropsProcesses). The agentbase snapshot is built from the recipe's steps with the SDK's declarative
// builder, on the base image the Dockerfile's FROM names, on the first connection that needs it: the Worker reads no file, so it writes no
// Dockerfile. Headless: no terminal, so a session runs by turns.
import type { Daytona } from "@daytonaio/sdk";
import { z } from "zod";
import { memoryBuildLock, parseRecipe } from "../../src/sandbox/image.ts";
import { backgroundCommand, buildAgentbaseImage, parsePid, statusOf, TIMING, within } from "./sdk-common";
import DOCKERFILE from "./image.generated.ts";
import type { CheckOutcome, ListedState, SandboxDriver } from "./e2b";

const sdk = () => import("@daytonaio/sdk");

/** The state a listing reports for each sandbox state. A sandbox between states (starting, stopping, archiving) reports none. */
const LISTED: Record<string, ListedState | undefined> = { started: "running", stopped: "paused", paused: "paused", archived: "paused" };

const RECIPE = parseRecipe(DOCKERFILE);
/** The base image the recipe's steps are added to: the Dockerfile's FROM. */
const BASE = z.string().min(1).parse(/^FROM\s+(\S+)/m.exec(DOCKERFILE)?.[1]);
const BUILDS = memoryBuildLock();

async function client(apiKey: string): Promise<Daytona> {
  const { Daytona } = await sdk();
  return new Daytona({ apiKey });
}

/** Whether the snapshot `name` exists. Daytona answers a snapshot that does not exist with a not-found error. */
async function hasImage(daytona: Daytona, name: string): Promise<boolean> {
  try {
    await daytona.snapshot.get(name);
    return true;
  } catch (err) {
    if (isGone(err)) return false;
    throw err;
  }
}

/** The agentbase snapshot's name, built on the account first when it does not exist yet. */
async function agentbaseImage(apiKey: string): Promise<string> {
  const daytona = await client(apiKey);
  return buildAgentbaseImage(
    RECIPE,
    {
      hasImage: (name) => hasImage(daytona, name),
      async buildImage(name, steps, log) {
        const { Image } = await sdk();
        await daytona.snapshot.create({ name, image: Image.base(BASE).runCommands(...steps) }, { onLogs: log });
      },
    },
    BUILDS,
  );
}

const isGone = (err: unknown): boolean => err instanceof Error && err.name === "DaytonaNotFoundError";

/** The driver the Worker calls for a Daytona sandbox. Each call takes the key the Worker opened from the vault. */
export const daytona: SandboxDriver = {
  supervisor: "process",
  timeout: { min: 1, max: null },
  sizes: { fixed: true },
  dropsProcesses: true,
  async check(apiKey): Promise<CheckOutcome> {
    try {
      await within(TIMING.call, "the key check", (await client(apiKey)).list().next());
      return "ok";
    } catch (err) {
      const status = statusOf(err);
      return status === 401 || status === 403 ? "refused" : "unavailable";
    }
  },
  async create(apiKey, { image, metadata }) {
    const box = await (await client(apiKey)).create({
      snapshot: image ?? (await agentbaseImage(apiKey)),
      labels: metadata,
      autoStopInterval: TIMING.safetyNetMinutes,
    });
    return box.id;
  },
  async pause(apiKey, id) {
    const daytona = await client(apiKey);
    await within(TIMING.call, `sandbox ${id} stop`, daytona.stop(await daytona.get(id)));
  },
  async resume(apiKey, id) {
    const daytona = await client(apiKey);
    const box = await within(TIMING.call, `sandbox ${id}`, daytona.get(id));
    if (box.state !== "started") await daytona.start(box);
  },
  async destroy(apiKey, id) {
    const daytona = await client(apiKey);
    try {
      await daytona.delete(await daytona.get(id));
    } catch (err) {
      if (!isGone(err)) throw err; // already gone counts as destroyed
    }
  },
  async list(apiKey) {
    const daytona = await client(apiKey);
    const all: { id: string; state: ListedState; metadata: Record<string, string> }[] = [];
    for await (const box of daytona.list()) {
      const state = LISTED[box.state ?? ""];
      if (state !== undefined) all.push({ id: box.id, state, metadata: box.labels ?? {} });
    }
    return all;
  },
  async run(apiKey, id, command) {
    const daytona = await client(apiKey);
    const { exitCode, result } = await (await daytona.get(id)).process.executeCommand(command, undefined, undefined, TIMING.call / 1000);
    if (exitCode !== 0) throw new Error(`exit ${exitCode}: ${result}`);
    return result;
  },
  async start(apiKey, id, command) {
    const daytona = await client(apiKey);
    const { exitCode, result } = await (await daytona.get(id)).process.executeCommand(backgroundCommand(command), undefined, undefined, TIMING.call / 1000);
    if (exitCode !== 0) throw new Error(`exit ${exitCode}: ${result}`);
    return parsePid(result);
  },
  async publishPort(apiKey, id, port) {
    // Public, as the other providers publish a port: Daytona's preview links are private by default and need a token, so the sandbox's
    // previews are made public first.
    const box = await (await client(apiKey)).get(id);
    if (!box.public) await box.setPublic(true);
    return (await box.getPreviewLink(port)).url;
  },
  isGone,
};
