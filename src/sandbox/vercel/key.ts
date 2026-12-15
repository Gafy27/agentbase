// The Vercel key: an access token and the team and project its sandboxes belong to. Vercel's API needs all three on every call, so the
// connection stores them together (composeKey, src/sandbox/sandbox.ts) and nothing is read from the environment (P8.1 D5).

import { z } from "zod";
import type { KeyField } from "../sandbox.ts";

export const VERCEL_KEY_FIELDS: readonly KeyField[] = [
  { name: "teamId", label: "Vercel team ID (team_…)", secret: false },
  { name: "projectId", label: "Vercel project ID (prj_…)", secret: false },
  { name: "token", label: "Vercel access token", secret: true },
];

const VercelKey = z.object({ token: z.string().min(1), teamId: z.string().min(1), projectId: z.string().min(1) });
export type VercelKey = z.infer<typeof VercelKey>;

/** The three parts of a stored key. A key that is not one says which form it should have, without repeating any of it. */
export function parseVercelKey(apiKey: string): VercelKey {
  let parsed: unknown;
  try {
    parsed = JSON.parse(apiKey);
  } catch {
    parsed = undefined;
  }
  const key = VercelKey.safeParse(parsed);
  if (!key.success) throw new Error("a Vercel key is a team ID, a project ID and an access token: add it again with all three");
  return key.data;
}
