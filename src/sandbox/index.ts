import type { Provider } from "../agent-spec/index.ts";
import type { SandboxAdapter } from "../worker/ports.ts";
import { Config, shellAdapter } from "./adapter.ts";
import { daytonaDriver } from "./daytona.ts";
import { e2bDriver } from "./e2b.ts";
import { instaboxDriver } from "./instabox.ts";

/** One adapter per provider. Each SDK reads its own API key from the environment on first use. */
export function sandboxAdapters(env: Record<string, string | undefined> = process.env): Record<Provider, SandboxAdapter> {
  const cfg = Config.parse(env);
  const adapter = (driver: Parameters<typeof shellAdapter>[0]) => shellAdapter(driver, cfg.AGENTBASE_IMAGE_TAG);
  return { e2b: adapter(e2bDriver(cfg)), daytona: adapter(daytonaDriver(cfg)), instabox: adapter(instaboxDriver(cfg)) };
}
