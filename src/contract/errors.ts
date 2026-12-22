// The one error body every host answers with. A refused request names its fields (`issues`); a refused action may name a cause and the
// agent it concerns (src/agent/failures.ts); the cloud adds the request id its logs carry. Only `error` is always present.

import { z } from "zod";

/** One refused field: where in the request it is, and what is wrong with it. */
export const Issue = z.object({ path: z.array(z.union([z.string(), z.number()])), message: z.string() });
export type Issue = z.infer<typeof Issue>;

export const ErrorBody = z.object({
  error: z.string().min(1),
  issues: z.array(Issue).optional(),
  /** The cause a route names, as src/agent/failures.ts spells it. Each client shows one text for each cause. */
  cause: z.string().optional(),
  agent: z.string().optional(),
  request_id: z.string().optional(),
});
export type ErrorBody = z.infer<typeof ErrorBody>;

/** The body of a route the host does not serve (the Worker's 404 for an ADE, a tool, a device or a terminal). */
export const NOT_AVAILABLE = "not available on this server";
