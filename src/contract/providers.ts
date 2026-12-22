// Provider keys and the sizes each sandbox provider allows. A key is never returned: a listing names it by provider and name only.

import { z } from "zod";

export const ProviderName = z.string().min(1);
/** A connection's name, `default` when none is given (src/sandbox/record.ts DEFAULT_CONNECTION). */
export const ConnectionName = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/);
export const DEFAULT_CONNECTION = "default";

/** GET /providers: a provider key, by its provider and name. */
export const ProviderConnection = z.object({ provider: ProviderName, name: ConnectionName, updated_at: z.string() });
export type ProviderConnection = z.infer<typeof ProviderConnection>;
export const ProviderConnections = z.array(ProviderConnection);

/** POST /providers: a key as one string, or, for a provider whose key has parts (its keyFields), the parts by field name. Exactly one of the two. */
export const ProviderAdd = z
  .strictObject({
    provider: ProviderName,
    name: ConnectionName.default(DEFAULT_CONNECTION),
    key: z.string().min(1).optional(),
    fields: z.record(z.string(), z.string()).optional(),
  })
  .refine((b) => (b.key === undefined) !== (b.fields === undefined), { message: "send either key or fields" });
export type ProviderAdd = z.input<typeof ProviderAdd>;

/** DELETE /providers/:id?name= : `id` is the provider, `name` the connection (default). */
export const ProviderParams = z.object({ id: z.string().min(1) });
export const ProviderQuery = z.object({ name: ConnectionName.default(DEFAULT_CONNECTION) });

/** A part of a key that has parts (Vercel's team, project and token): a secret part is typed hidden. */
export const KeyField = z.object({ name: z.string(), label: z.string(), secret: z.boolean() });
export type KeyField = z.infer<typeof KeyField>;

/**
 * The sizes a sandbox provider allows, as the host has them: cpu and memory as allowed pairs, as ranges, or fixed by the provider
 * (E2B takes a template, so `fixed` is true and a machine's cpu and memory are null).
 */
const Range = z.tuple([z.number(), z.number()]);
export const SandboxSizes = z.union([
  z.object({ pairs: z.array(Range) }),
  z.object({ cpu: Range, memory: Range }),
  z.object({ fixed: z.literal(true) }),
]);

/** GET /sandbox-providers: each provider the host runs, with its sizes, and its key's parts when the key has several. */
export const SandboxProvider = z.object({
  name: ProviderName,
  sizes: SandboxSizes,
  keyFields: z.array(KeyField).optional(),
});
export const SandboxProviders = z.array(SandboxProvider);
export type SandboxProvider = z.infer<typeof SandboxProvider>;
