// The E2B sandbox driver (P2.4). Every call takes the key the Worker opened from the vault; nothing is read from the environment.
// Sandboxes are created with onTimeout "pause", so an idle one pauses (and keeps its memory) instead of dying.
import { z } from "zod";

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

/** The E2B SDK loads on first use. Its node:os import does not load in the test pool, so a top-level import would break every test. */
const sdk = () => import("e2b");

/** The error names the SDK gives a sandbox that does not exist (SandboxNotFoundError is a NotFoundError, under its own name). */
const GONE = new Set(["NotFoundError", "SandboxNotFoundError"]);

export interface SandboxDriver {
  /** The idle timeout a machine on this provider may set, in minutes. */
  timeout: { readonly min: number; readonly max: number };
  /** The size a machine on this provider has. E2B takes a template, not cpu and memory, so its size is fixed by the provider. */
  sizes: { readonly fixed: true };
  /** Creates a sandbox and returns its id. The metadata names the machine, so a listing can find it. */
  create(apiKey: string, options: { image?: string; timeoutMinutes: number; metadata: Record<string, string> }): Promise<string>;
  pause(apiKey: string, sandboxId: string): Promise<void>;
  /** Connecting to a paused sandbox resumes it. */
  resume(apiKey: string, sandboxId: string, timeoutMinutes: number): Promise<void>;
  /** Destroys a sandbox. A sandbox that is already gone counts as destroyed. */
  destroy(apiKey: string, sandboxId: string): Promise<void>;
  list(apiKey: string): Promise<{ id: string; state: ListedState; metadata: Record<string, string> }[]>;
  /** Runs a command and returns its stdout. The sandbox is resumed first if it is paused. */
  run(apiKey: string, sandboxId: string, command: string, timeoutMinutes: number): Promise<string>;
  /** Starts a shell with a tty. `onData` gets each chunk of its output, in order. Connecting resumes a paused sandbox. */
  openPty(
    apiKey: string,
    sandboxId: string,
    timeoutMinutes: number,
    size: PtySize,
    onData: (chunk: Uint8Array) => void,
  ): Promise<PtyHandle>;
  /** Starts a command in the background and returns its process id. It keeps running after this returns (a turn's run). */
  start(apiKey: string, sandboxId: string, command: string, timeoutMinutes: number): Promise<number>;
  /** True for the provider's error that says the sandbox no longer exists. */
  isGone(err: unknown): boolean;
  /** One read-only call with the key. It never throws: a refused key and a failed call are outcomes. */
  check(apiKey: string): Promise<CheckOutcome>;
}

export const e2b: SandboxDriver = {
  timeout: E2B_TIMEOUT,
  sizes: { fixed: true },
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
  async create(apiKey, { image, timeoutMinutes, metadata }) {
    const { Sandbox } = await sdk();
    const options = { apiKey, metadata, timeoutMs: timeoutMinutes * 60_000, lifecycle: { onTimeout: "pause" as const } };
    const sandbox = image ? await Sandbox.create(image, options) : await Sandbox.create(options);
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
