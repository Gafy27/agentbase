// The sandbox providers this Worker accepts, each with its driver (P7.1). A provider joins this list in the change that passes its live
// test (`npm run test:live -- <provider>`); the API, the key check and the machine routes all read it. Only driver modules are imported
// here, never a Worker binding, so the live test can import it in Node.
import { agent37 } from "./agent37";
import { boat } from "./boat";
import { boxd } from "./boxd";
import { daytona } from "./daytona";
import { e2b, type SandboxDriver } from "./e2b";
import { freestyle } from "./freestyle";
import { instabox } from "./instabox";
import { vercel } from "./vercel";

export const CLOUD_PROVIDERS = { e2b, agent37, vercel, freestyle, boxd, boat, instabox, daytona } satisfies Record<string, SandboxDriver>;

export type ProviderName = keyof typeof CLOUD_PROVIDERS;
export const PROVIDER_LIST = Object.keys(CLOUD_PROVIDERS) as [ProviderName, ...ProviderName[]];
/** The provider a machine gets when it names none. */
export const DEFAULT_PROVIDER: ProviderName = "e2b";
