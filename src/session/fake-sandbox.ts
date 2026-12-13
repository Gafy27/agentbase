// A sandbox adapter for tests (interactive.test.ts, terminal.test.ts). It records each call in order. `variant` picks the attach
// category the adapter is in: `pty` (openPty), `ssh` (sshCredentials), or `none` (neither, so the attach path refuses it).

import type { SandboxRecord } from "../sandbox/record.ts";
import type { PtyHandle, PtySize } from "../sandbox/pty.ts";
import { SandboxGoneError, type SandboxAdapter } from "../ports.ts";

export function fakeSandbox(variant: "pty" | "ssh" | "none" = "pty") {
  const calls: string[] = [];
  const commands: string[] = [];
  const gone = new Set<string>();
  /** One record per pty opened: what was written to it, and the sizes it was resized to. */
  const ptys: { sandbox: string; writes: string[]; resizes: PtySize[] }[] = [];
  let created = 0;
  const base = {
    imageTag: "agentbase-test",
    async ensureImage() {
      calls.push("ensureImage");
    },
    async create(spec: Pick<SandboxRecord, "cpu" | "memory_gib" | "image">, tag: string) {
      created += 1;
      calls.push(`create:${tag}:${spec.cpu}x${spec.memory_gib}`);
      return `sbx-${created}`;
    },
    async run(id: string, command: string) {
      calls.push(`run:${id}`);
      if (gone.has(id)) throw new SandboxGoneError(`sandbox ${id} is gone`);
      commands.push(command);
      return "";
    },
  };
  const pty = {
    async openPty(sandbox: string, _size: PtySize, _onData: (chunk: Uint8Array) => void): Promise<PtyHandle> {
      if (gone.has(sandbox)) throw new SandboxGoneError(`sandbox ${sandbox} is gone`);
      const record = { sandbox, writes: [] as string[], resizes: [] as PtySize[] };
      ptys.push(record);
      return {
        write: async (data) => void record.writes.push(new TextDecoder().decode(data)),
        resize: async (size) => void record.resizes.push(size),
        close: async () => undefined,
        exited: new Promise<void>(() => undefined),
      };
    },
  };
  const ssh = {
    async sshCredentials(id: string, publicKey: string, ttlSeconds: number) {
      calls.push(`ssh:${id}:${ttlSeconds}`);
      return { host: "gw.test", port: 2222, username: "m", certificate: `cert:${publicKey.trim()}`, knownHostsLine: "@cert-authority [gw.test]:2222 ca" };
    },
  };
  const extra = variant === "pty" ? { attach: "pty", ...pty } : variant === "ssh" ? { attach: "ssh", ...ssh } : {};
  const adapter = { ...base, ...extra } as unknown as SandboxAdapter;
  return { calls, commands, gone, ptys, adapter, created: () => created };
}
