// The E2B sandbox driver (P2.4). Every call takes the key the Worker opened from the vault; nothing is read from the environment.
// Sandboxes are created with onTimeout "pause", so an idle one pauses (and keeps its memory) instead of dying.
import { z } from "zod";
import type { Supervisor } from "../../src/sandbox/sandbox.ts";
import type { SshAttach } from "../../src/contract/sessions.ts";
import { ensureImage, memoryBuildLock, parseRecipe, sizedTarget } from "../../src/sandbox/image.ts";
import { MIB_PER_GIB, SANDBOX_SIZES, type Sizes, type SizeChoice } from "../../src/sandbox/sizes.ts";
import { serviceTemplate } from "../../src/sandbox/e2b/template.ts";
import DOCKERFILE from "./image.generated.ts";

/** E2B's own lifetime limits for a sandbox, in minutes. A machine's idle timeout must fall inside them. */
const E2B_TIMEOUT = { min: 1, max: 1440 } as const;

/** The deadline of one provider call. The SDK sets none of its own, and a call left waiting holds the request. */
const CALL_MS = 60_000;

const E2B_API = "https://api.e2b.app";
/** E2B's list of sandboxes is an array. Any other 200 body is not E2B, such as a captive portal. */
const e2bSandboxList = z.array(z.looseObject({ sandboxID: z.string() }));

/** A key check's answer: accepted, refused by the provider, or not checkable (a network or provider failure). */
export type CheckOutcome = "ok" | "refused" | "unavailable";

/** The sandbox states E2B reports. Anything else is not listed. */
export type ListedState = "running" | "paused";

export interface PtySize {
  cols: number;
  rows: number;
}

/** A shell with a tty in a sandbox. `exited` settles once the process has ended, however it ended. */
export interface PtyHandle {
  write(data: Uint8Array): Promise<void>;
  resize(size: PtySize): Promise<void>;
  close(): Promise<void>;
  exited: Promise<void>;
}

/** The agentbase template's recipe, from image/Dockerfile (generated into this bundle by scripts/sync-image.mjs). Its name is the image's hash. */
const RECIPE = parseRecipe(DOCKERFILE);
/** One build lock for the isolate: two sandboxes created at once share one template build. */
const BUILDS = memoryBuildLock();
/** The timeouts of a template build, the same as the desktop's defaults (src/config.ts). */
const IMAGE_BUILD_MS = 30 * 60_000;
const IMAGE_POLL_MS = 15_000;

/**
 * The agentbase template at the machine's size, built on the account first when it does not exist yet. A template fixes the CPU and
 * memory its sandboxes get, so each size is a template of its own (src/sandbox/image.ts sizedTarget). With no size, the base template.
 */
async function agentbaseImage(apiKey: string, size: SizeChoice): Promise<string> {
  const { Template } = await sdk();
  const target = size.cpu !== null && size.memory_gib !== null ? sizedTarget(RECIPE.image, { cpu: size.cpu, memory_gib: size.memory_gib }) : { name: RECIPE.image };
  await ensureImage(
    {
      hasImage: (name) => Template.exists(name, { apiKey }),
      buildImage: (name, _steps, log, built) =>
        Template.build(serviceTemplate(Template, DOCKERFILE), name, {
          apiKey,
          onBuildLogs: (entry) => log(entry.message),
          ...(built && { cpuCount: built.cpu, memoryMB: built.memory_gib * MIB_PER_GIB }),
        }).then(() => undefined),
    },
    RECIPE,
    { lock: BUILDS, timeoutMs: IMAGE_BUILD_MS, pollMs: IMAGE_POLL_MS, log: console.log, progress: () => {} },
    target,
  );
  return target.name;
}

/** The E2B SDK loads on first use. Its node:os import does not load in the test pool, so a top-level import would break every test. */
const sdk = () => import("e2b");

/** The error names the SDK gives a sandbox that does not exist (SandboxNotFoundError is a NotFoundError, under its own name). */
const GONE = new Set(["NotFoundError", "SandboxNotFoundError"]);

export interface SandboxDriver {
  /** How an ADE's service runs on this provider. E2B has no systemd, so a process loop does it (src/sandbox/e2b/index.ts). */
  supervisor: Supervisor;
  /** The idle timeout a machine on this provider may set, in minutes. A null max has no upper limit. */
  timeout: { readonly min: number; readonly max: number | null };
  /** The sizes a machine on this provider may have (src/sandbox/sizes.ts). `fixed` for a provider that fixes its size. */
  sizes: Sizes;
  /**
   * Creates a sandbox and returns its id. The metadata names the machine, so a listing can find it. `size` is the machine's cpu and memory;
   * null means the provider's own. A provider that fixes its size ignores it.
   */
  create(apiKey: string, options: { image?: string; size: SizeChoice; timeoutMinutes: number; metadata: Record<string, string> }): Promise<string>;
  pause(apiKey: string, sandboxId: string): Promise<void>;
  /** Connecting to a paused sandbox resumes it. */
  resume(apiKey: string, sandboxId: string, timeoutMinutes: number): Promise<void>;
  /** Destroys a sandbox. A sandbox that is already gone counts as destroyed. */
  destroy(apiKey: string, sandboxId: string): Promise<void>;
  list(apiKey: string): Promise<{ id: string; state: ListedState; metadata: Record<string, string> }[]>;
  /** Runs a command and returns its stdout. The sandbox is resumed first if it is paused. */
  run(apiKey: string, sandboxId: string, command: string, timeoutMinutes: number): Promise<string>;
  /**
   * The ssh path into a sandbox, for a provider that has one: where to connect, as whom, and the host key to pin. Optional: a provider with no
   * ssh path leaves it out, and its sessions attach by pty only (interactive.ts sshAttach answers 409 for it). E2B has none.
   */
  sshCredentials?(apiKey: string, sandboxId: string, publicKey: string, timeoutMinutes: number): Promise<Omit<SshAttach, "command">>;
  /**
   * The address a computer reaches a port of the sandbox at, as `https://...`. Optional: a provider that cannot publish a port leaves it out,
   * and an ADE that needs one says so by the provider's name (src/ades.ts).
   */
  publishPort?(apiKey: string, sandboxId: string, port: number, timeoutMinutes: number): Promise<string>;
  /**
   * Starts a shell with a tty. `onData` gets each chunk of its output, in order. Connecting resumes a paused sandbox. Optional: a headless
   * provider (Agent37) has no terminal, and user.ts fails the terminal at once.
   */
  openPty?(apiKey: string, sandboxId: string, timeoutMinutes: number, size: PtySize, onData: (chunk: Uint8Array) => void): Promise<PtyHandle>;
  /**
   * True for a provider whose stop drops the sandbox's processes (Vercel's): a resume then starts its service loops again
   * (machines.ts resumeSandbox), so a paired ADE answers again without a new pairing. Optional: a provider that keeps them leaves it out.
   */
  dropsProcesses?: true;
  /** Starts a command in the background and returns its process id. It keeps running after this returns (a turn's run). */
  start(apiKey: string, sandboxId: string, command: string, timeoutMinutes: number): Promise<number>;
  /** True for the provider's error that says the sandbox no longer exists. */
  isGone(err: unknown): boolean;
  /** One read-only call with the key. It never throws: a refused key and a failed call are outcomes. */
  check(apiKey: string): Promise<CheckOutcome>;
}

export const e2b: SandboxDriver = {
  supervisor: "process",
  timeout: E2B_TIMEOUT,
  sizes: SANDBOX_SIZES.e2b,
  async check(apiKey) {
    try {
      const res = await fetch(`${E2B_API}/v2/sandboxes?limit=1`, { headers: { "X-API-KEY": apiKey } });
      if (res.status === 401 || res.status === 403) return "refused";
      if (!res.ok) return "unavailable";
      return e2bSandboxList.safeParse(await res.json()).success ? "ok" : "unavailable";
    } catch {
      return "unavailable";
    }
  },
  async create(apiKey, { image, size, timeoutMinutes, metadata }) {
    const { Sandbox } = await sdk();
    // The sandbox's URLs (where a published port is served) need no traffic access token. Without this, E2B refuses requests to them
    // with a 403 whenever the project's default has made sandboxes private.
    const options = {
      apiKey,
      metadata,
      timeoutMs: timeoutMinutes * 60_000,
      lifecycle: { onTimeout: "pause" as const },
      network: { allowPublicTraffic: true },
    };
    // An explicit image is used as given: a template fixes its own size, so the machine's size is not applied to it. Without one, the
    // sandbox starts from the agentbase template at the machine's size.
    const sandbox = await Sandbox.create(image ?? (await agentbaseImage(apiKey, size)), options);
    return sandbox.sandboxId;
  },
  async pause(apiKey, sandboxId) {
    const { Sandbox } = await sdk();
    await Sandbox.pause(sandboxId, { apiKey });
  },
  async resume(apiKey, sandboxId, timeoutMinutes) {
    const { Sandbox } = await sdk();
    await Sandbox.connect(sandboxId, { apiKey, timeoutMs: timeoutMinutes * 60_000 });
  },
  async destroy(apiKey, sandboxId) {
    const { Sandbox } = await sdk();
    try {
      await Sandbox.kill(sandboxId, { apiKey });
    } catch (err) {
      if (!e2b.isGone(err)) throw err;
    }
  },
  async list(apiKey) {
    const { Sandbox } = await sdk();
    const pages = Sandbox.list({ apiKey });
    const all: { id: string; state: ListedState; metadata: Record<string, string> }[] = [];
    while (pages.hasNext) {
      for (const info of await pages.nextItems({ requestTimeoutMs: CALL_MS })) {
        all.push({ id: info.sandboxId, state: info.state, metadata: info.metadata });
      }
    }
    return all;
  },
  async run(apiKey, sandboxId, command, timeoutMinutes) {
    const { Sandbox } = await sdk();
    const sandbox = await Sandbox.connect(sandboxId, { apiKey, timeoutMs: timeoutMinutes * 60_000 });
    return (await sandbox.commands.run(command, { requestTimeoutMs: CALL_MS, timeoutMs: CALL_MS })).stdout;
  },
  // E2B serves each port at its own host; the host is public unless the sandbox was made private (as the local driver, src/sandbox/e2b/driver.ts).
  async publishPort(apiKey, sandboxId, port, timeoutMinutes) {
    const { Sandbox } = await sdk();
    const sandbox = await Sandbox.connect(sandboxId, { apiKey, timeoutMs: timeoutMinutes * 60_000 });
    return `https://${sandbox.getHost(port)}`;
  },
  async openPty(apiKey, sandboxId, timeoutMinutes, size, onData) {
    const { Sandbox } = await sdk();
    const timeoutMs = timeoutMinutes * 60_000;
    const sandbox = await Sandbox.connect(sandboxId, { apiKey, timeoutMs });
    const pty = await sandbox.pty.create({ cols: size.cols, rows: size.rows, onData, timeoutMs });
    return {
      write: (data) => sandbox.pty.sendInput(pty.pid, data),
      resize: (next) => sandbox.pty.resize(pty.pid, next),
      close: async () => {
        await pty.kill();
      },
      // A process that exits non-zero rejects wait(); either way it has ended.
      exited: pty.wait().then(
        () => undefined,
        () => undefined,
      ),
    };
  },
  async start(apiKey, sandboxId, command, timeoutMinutes) {
    const { Sandbox } = await sdk();
    const sandbox = await Sandbox.connect(sandboxId, { apiKey, timeoutMs: timeoutMinutes * 60_000 });
    const handle = await sandbox.commands.run(command, { background: true, requestTimeoutMs: CALL_MS, timeoutMs: timeoutMinutes * 60_000 });
    return handle.pid;
  },
  isGone: (err) => err instanceof Error && GONE.has(err.name),
};
