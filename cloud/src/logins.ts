// Keeps a stored agent login current after an agent ran with it. An agent that refreshes its OAuth token rotates the refresh token: the one
// the Worker stored is spent the moment the agent refreshes, and the next run that writes it back into a sandbox fails with "OAuth session
// expired and could not be refreshed". So the login the sandbox holds after a run is read back and stored here, when it is a refreshed one.
import { isLoginFile, type LoginProvider } from "./providers";
import { keyringOf } from "./settings";
import { openColumn, sealColumn, type SealedColumn } from "./vault";
import type { Env } from "./env";

/** The one User method a refresh needs: a compare-and-swap on the stored login. The object's own copy and a stub of it both fit. */
export interface LoginStore {
  replaceSubscription(userId: string, provider: string, expected: Uint8Array, sealed: SealedColumn): boolean | Promise<boolean>;
}

/** A login as the User object keeps it: its sealed bytes, and the key that sealed them (null for a column sealed before key ids). */
export interface StoredLogin {
  sealed: Uint8Array;
  key_id: string | null;
}

/**
 * Stores the login a sandbox read back, when the agent refreshed it. `given` is the sealed login the run was started with. It is replaced
 * only while it is still the stored login: a login connected or refreshed since is never overwritten by an older one. A read-back that is not
 * that provider's login file, or that is the same login as `given`, stores nothing. Returns whether a login was stored. Never throws on the
 * content: the caller has already decided the run ended, and a failure here keeps the stored login as it was.
 */
export async function storeRefreshedLogin(env: Env, store: LoginStore, userId: string, provider: LoginProvider, given: StoredLogin, readBack: string): Promise<boolean> {
  if (readBack.trim() === "" || !isLoginFile(provider, readBack)) return false;
  const keyring = keyringOf(env);
  const current = openColumn(keyring, given.sealed, given.key_id);
  if (JSON.stringify(JSON.parse(current)) === JSON.stringify(JSON.parse(readBack))) return false;
  const sealed = sealColumn(keyring, readBack);
  return store.replaceSubscription(userId, provider, given.sealed, sealed);
}
