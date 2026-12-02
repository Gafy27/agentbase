import { PROVIDERS, type Provider } from "../agent-spec/index.ts";
import type { SandboxAdapter } from "../worker/ports.ts";
import { Config, shellAdapter } from "./adapter.ts";
import { daytonaDriver } from "./daytona.ts";
import { e2bDriver } from "./e2b.ts";
import { instaboxDriver, InstaboxConfig } from "./instabox.ts";

/** The variable each provider's SDK reads its key from. */
const KEY_VARIABLE: Record<Provider, string> = { e2b: "E2B_API_KEY", daytona: "DAYTONA_API_KEY", instabox: "INSTABOX_API_KEY" };

/**
 * One adapter per provider that has its key in the environment. A provider without a key gets no adapter, so the worker's
 * loops skip it instead of failing on every pass.
 */
export function sandboxAdapters(env: Record<string, string | undefined> = process.env): Partial<Record<Provider, SandboxAdapter>> {
  const cfg = Config.parse(env);
  const adapter = (driver: Parameters<typeof shellAdapter>[0]) => shellAdapter(driver, cfg.AGENTBASE_IMAGE_TAG);
  const all: Record<Provider, SandboxAdapter> = {
    e2b: adapter(e2bDriver(cfg)),
    daytona: adapter(daytonaDriver(cfg)),
    instabox: adapter(instaboxDriver(cfg, InstaboxConfig.parse(env))),
  };
  return Object.fromEntries(PROVIDERS.filter((p) => env[KEY_VARIABLE[p]]).map((p) => [p, all[p]]));
}
