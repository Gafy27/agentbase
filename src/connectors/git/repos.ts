// The repositories a person's forge connection can see, for picking one to start a session in. The token is opened here and used for
// one request to the forge; it is never returned. A forge without a list (its provider has no listRepos) answers with a conflict.

import { open } from "../../credentials/vault.ts";
import { ConflictError, usableToolConnections, type Db } from "../../storage/store.ts";
import { gitProvider } from "./registry.ts";
import { renewGitHubSignIns } from "../github/sign-in.ts";
import type { GitRepo } from "./provider.ts";

export async function listGitRepos(db: Db, secret: Buffer, user: string, providerId: string): Promise<GitRepo[]> {
  const provider = gitProvider(providerId);
  if (!provider?.listRepos) throw new ConflictError(`${providerId} has no repository list yet: start the session with --repo <url>`);
  await renewGitHubSignIns(db, secret, user);
  const connection = usableToolConnections(db, user, provider.id).find((c) => c.sealed);
  if (!connection?.sealed) throw new ConflictError(`connect ${provider.id} first: agentbase connect ${provider.id}`);
  return provider.listRepos(open(secret, Buffer.from(connection.sealed)), connection.details);
}
