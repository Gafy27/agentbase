// Gives cloudflare:test's `env` the same bindings the Worker declares.
import type { Env } from "../src/index";

declare module "cloudflare:test" {
  interface ProvidedEnv extends Env {}
}
