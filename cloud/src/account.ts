// Sign-out and account deletion (P1.3). Logout ends the caller's sign-in family and nothing else. Deletion runs in four steps:
// the User object refuses every later request, each sandbox is destroyed at its provider, the object's storage is wiped, then the
// user's backups are deleted (P6.3). A sandbox or backup that cannot be deleted is listed in the response so the user can remove it
// by hand, and the account is still deleted.
import { z } from "zod";
import { deleteBackups } from "./backups";
import { HttpError, jsonBody } from "./http";
import { principalOf, userObject, type RouteContext, type UserStub } from "./access";
import { CLOUD_PROVIDERS } from "./drivers";
import { apiKeyOf } from "./machines";
import { PROVIDER_NAMES } from "./providers";
import type { Env } from "./env";
import type { SandboxRow } from "./user";

/** The owner types the login name back to confirm deletion (owner.ts). */
const deleteBody = z.object({ confirm: z.string().min(1).max(64) });

/**
 * Destroys a sandbox at its provider, with the key its connection holds. A sandbox whose provider has no driver, or whose key is
 * gone, cannot be destroyed here, so it is reported as left over.
 */
async function destroySandbox(env: Env, user: UserStub, userId: string, row: SandboxRow): Promise<boolean> {
  const provider = PROVIDER_NAMES.safeParse(row.provider);
  if (!provider.success) return false;
  try {
    const apiKey = await apiKeyOf(env, user, userId, provider.data, row.connection);
    if (apiKey === null) return false;
    await CLOUD_PROVIDERS[provider.data].destroy(apiKey, row.provider_sandbox_id);
    return true;
  } catch {
    return false;
  }
}

/** Revokes the session the caller presented, and the sign-in family it belongs to. */
export async function logout(ctx: RouteContext): Promise<Response> {
  const principal = principalOf(ctx);
  await userObject(ctx.env, principal.user_id).logout(principal.id);
  return Response.json({ revoked: true });
}

export async function deleteAccount(ctx: RouteContext): Promise<Response> {
  const principal = principalOf(ctx);
  const body = await jsonBody(ctx.request, deleteBody);
  const user = userObject(ctx.env, principal.user_id);

  // Step 1: a wrong confirmation changes nothing; a right one refuses every request from now on.
  if (!(await user.beginDeletion(body.confirm))) {
    throw new HttpError(400, "invalid request: confirm must be the account's login name");
  }

  // Step 2: destroy each sandbox. The ones that fail are listed, and deletion goes on.
  const sandboxesLeft: SandboxRow[] = [];
  for (const row of await user.sandboxesOf(principal.user_id)) {
    if (!(await destroySandbox(ctx.env, user, principal.user_id, row))) sandboxesLeft.push(row);
  }

  // Step 3: the provider keys, the sealed rows and every table in this object.
  await user.wipe();

  // Step 4: the daily backups in R2.
  const backupsLeft = await deleteBackups(ctx.env.BACKUPS, principal.user_id);
  return Response.json({ deleted: true, sandboxes_left: sandboxesLeft, backups_left: backupsLeft });
}
