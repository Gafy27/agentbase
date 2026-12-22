// GET /git/repos?provider= (the local server's listGitRepos, src/connectors/git/repos.ts): the repositories a person's forge connection can
// see, for picking one to start a session in. The provider's own list runs with the connection's token, renewed first when it ends soon
// (renewal.ts). A forge with no list answers 409, as the local server does; so does a forge the person has not connected.
import { HttpError } from "./http";
import { principalOf, userObject, type RouteContext } from "./access";
import { DEFAULT_GIT_PROVIDER, gitProvider } from "../../src/connectors/git/registry.ts";
import type { GitRepo } from "../../src/connectors/git/provider.ts";
import { usableForgeToken } from "./renewal";

/** The query the contract parsed: the forge to list, or the default one. */
export async function listGitRepos({ query }: { query: { provider?: string } }, ctx: RouteContext): Promise<GitRepo[]> {
  const providerId = query.provider ?? DEFAULT_GIT_PROVIDER;
  const provider = gitProvider(providerId);
  if (!provider?.listRepos) throw new HttpError(409, `${providerId} has no repository list yet: start the session with --repo <url>`);

  const userId = principalOf(ctx).user_id;
  const user = userObject(ctx.env, userId);
  const [connection] = await user.usableConnections(userId, provider.id);
  if (!connection) throw new HttpError(409, `connect ${provider.id} first: agentbase connect ${provider.id}`);
  const token = await usableForgeToken(ctx.env, user, userId, connection);

  const details: unknown = connection.details === null ? undefined : JSON.parse(connection.details);
  try {
    return await provider.listRepos(token, details);
  } catch (err) {
    // The forge's own message names the status it answered with; it never carries the token.
    throw new HttpError(502, err instanceof Error ? err.message : "the forge did not answer; try again");
  }
}
