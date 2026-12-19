// Spike: does the E2B SDK run a sandbox's full lifecycle from a Worker? create, exec, pause, resume, exec, kill.
import { Sandbox } from "e2b";

export interface Step {
  step: string;
  ok: boolean;
  ms: number;
  detail?: string;
}

export async function e2bLifecycle(apiKey: string): Promise<{ ok: boolean; sandboxId?: string; steps: Step[] }> {
  const steps: Step[] = [];
  let sandboxId: string | undefined;
  const run = async <T>(step: string, fn: () => Promise<T>, detail?: (v: T) => string): Promise<T | undefined> => {
    const started = Date.now();
    try {
      const value = await fn();
      steps.push({ step, ok: true, ms: Date.now() - started, detail: detail?.(value) });
      return value;
    } catch (err) {
      steps.push({ step, ok: false, ms: Date.now() - started, detail: (err as Error).message.slice(0, 300) });
      return undefined;
    }
  };

  const box = await run("create", () => Sandbox.create({ apiKey, timeoutMs: 60_000 }), (s) => s.sandboxId);
  if (!box) return { ok: false, steps };
  sandboxId = box.sandboxId;

  await run("exec", () => box.commands.run("echo hello-from-worker"), (r) => r.stdout.trim());
  await run("pause", () => box.pause(), () => "paused");
  const resumed = await run("connect (resume)", () => Sandbox.connect(sandboxId!, { apiKey, timeoutMs: 60_000 }), () => "resumed");
  if (resumed) await run("exec after resume", () => resumed.commands.run("echo still-here"), (r) => r.stdout.trim());
  await run("kill", () => (resumed ?? box).kill(), () => "killed");

  return { ok: steps.every((s) => s.ok), sandboxId, steps };
}
