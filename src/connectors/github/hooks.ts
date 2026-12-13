// GitHub's hooks (docs/tokens-on-demand.md): the token a session asks the gateway for, the repositories a connection covers, the sandbox's
// environment and files, and the device flow. Git and gh talk to GitHub directly; nothing here rewrites a request.
// Built with the env of the process that runs them, so a process sees only the keys it may read (D7).

import { z } from "zod";
import { ConnectorRefused, type Env, type Hooks, type ToolConnection } from "../../gateway/definition.ts";
import { onSessionEnd } from "../../gateway/sessions.ts";
import type { Caller } from "../../storage/entities.ts";
import { GitHubRefused, mintToken, revokeToken, RepositoryRef, Scope } from "./app.ts";
import { deviceFlow } from "./device.ts";
import { CACHE_FILE, GH_WRAPPER, GH_WRAPPER_SOURCE, GIT_HELPER, GIT_HELPER_SOURCE, HELPER_DIR } from "./sandbox-files.ts";

const REPO_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** The repositories GitHub is wired for. A turn takes the connection's own access (P17.1 D2), so no access is asked for. */
export const GitHubOptions = z.strictObject({
  repositories: z.union([z.literal("*"), z.array(z.string().regex(REPO_NAME, "must be owner/name")).min(1)]),
});

/** What a sandbox asks for: its session, and the repositories it wants a token for (all its own when none is named). */
const IssueBody = z.strictObject({
  session: z.string().min(1),
  repositories: z.array(z.string().regex(REPO_NAME, "must be owner/name")).min(1).optional(),
});
const Details = z.object({ installation_id: z.coerce.number().int(), repositories: z.array(RepositoryRef) });

export function githubHooks(env: Env): Hooks {
  const app = env.AGENTBASE_GITHUB_APP_ID && env.AGENTBASE_GITHUB_APP_KEY
    ? { appId: String(env.AGENTBASE_GITHUB_APP_ID), pem: String(env.AGENTBASE_GITHUB_APP_KEY), api: String(env.AGENTBASE_GITHUB_API_UPSTREAM), fetch }
    : null;
  const gatewayEnv = (placeholder: string, session: string, address: string) => ({
    AGENTBASE_GITHUB_GATEWAY: address, AGENTBASE_GITHUB_SESSION: session, AGENTBASE_GITHUB_PLACEHOLDER: placeholder,
    // git's helpers: the reset (an empty value) drops any helper the image's git config names, such as `store`, so the only one left is ours.
    // useHttpPath sends the repository path to the helper, which asks for that repository's token alone.
    GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_0: "credential.helper", GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: "credential.https://github.com.helper", GIT_CONFIG_VALUE_1: GIT_HELPER,
    GIT_CONFIG_KEY_2: "credential.https://github.com.useHttpPath", GIT_CONFIG_VALUE_2: "true",
    GIT_TERMINAL_PROMPT: "0",
  });

  return {
    async issue(caller: Caller, raw: unknown) {
      const body = IssueBody.safeParse(raw);
      if (!body.success) throw new ConnectorRefused(400, "the token request is not valid: name a session, and repositories as owner/name");
      if (caller.session === null || caller.session !== body.data.session) throw new ConnectorRefused(401, "this placeholder is not for that session");
      const details = Details.safeParse(caller.details);
      const scope = Scope.safeParse(caller.scope);
      if (!app || !caller.connection_id || !details.success || !scope.success) throw new ConnectorRefused(401, "the GitHub connection is missing or broken");
      // Only repositories the session is bound to: anything else is refused here, before GitHub is asked.
      const bound = scope.data.repositories;
      const asked = body.data.repositories ?? bound.map((r) => r.full_name);
      const chosen = bound.filter((r) => asked.some((name) => name.toLowerCase() === r.full_name.toLowerCase()));
      const unbound = asked.find((name) => !bound.some((r) => r.full_name.toLowerCase() === name.toLowerCase()));
      if (unbound !== undefined) throw new ConnectorRefused(403, `${unbound} is not a repository of this session`);
      try {
        const minted = await mintToken(app, details.data.installation_id, { repositories: chosen, access: scope.data.access }, chosen.map((r) => r.full_name.split("/")[1]!));
        onSessionEnd(body.data.session, () => revokeToken(app, minted.token));
        return {
          token: minted.token, expires_at: minted.expires_at, permissions: minted.permissions,
          repositories: minted.repositories.map((r) => r.full_name),
        };
      } catch (err) {
        if (!(err instanceof GitHubRefused)) throw err;
        throw new ConnectorRefused(401, "the GitHub installation is no longer available: run agentbase connect github", err.message);
      }
    },

    options: (raw) => {
      const parsed = GitHubOptions.parse(raw);
      return parsed.repositories === "*" ? parsed : { ...parsed, repositories: [...parsed.repositories].sort() };
    },

    covers(connection: ToolConnection, raw) {
      const { repositories: asked } = GitHubOptions.parse(raw);
      const repos = Details.parse(connection.details).repositories;
      const named = asked === "*" ? null : asked.map((name) => name.toLowerCase());
      const covered = named === null ? repos.length > 0 : named.every((name) => repos.some((r) => r.full_name.toLowerCase() === name));
      if (!covered) return { reason: "no connection covers the listed repositories" };
      const chosen = named === null ? repos : repos.filter((r) => named.includes(r.full_name.toLowerCase()));
      return { scope: { repositories: chosen, access: connection.access } };
    },

    /** The environment: where the helpers ask for tokens, the session's placeholder (not a GitHub token), and git's helper settings. */
    sandbox({ address, placeholder, session }) {
      const name = `${String(env.AGENTBASE_GITHUB_APP_SLUG)}[bot]`;
      const email = `${String(env.AGENTBASE_GITHUB_BOT_ID)}+${name}@users.noreply.github.com`;
      return {
        ...gatewayEnv(placeholder, session, address),
        GIT_AUTHOR_NAME: name, GIT_COMMITTER_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_EMAIL: email,
      };
    },

    /** The two programs that get tokens for git and gh (sandbox-files.ts), and the directory they are found in, first on PATH. */
    sandboxFiles: () => ({
      files: [
        { path: GIT_HELPER, content: GIT_HELPER_SOURCE, mode: "755" },
        { path: GH_WRAPPER, content: GH_WRAPPER_SOURCE, mode: "755" },
      ],
      path: [HELPER_DIR],
    }),

    /** Session start: the old cache is removed, then one session-wide token is seeded and gh is logged in with it. A failed seed is not fatal: git and gh then fail closed on their own. */
    sandboxSetup: () => [`rm -f ${CACHE_FILE}`, `${GIT_HELPER} seed || true`],

    // The API runs the device flow with the App's public identity only; it never holds the private key (D7).
    device: env.AGENTBASE_GITHUB_CLIENT_ID ? deviceFlow({
      clientId: String(env.AGENTBASE_GITHUB_CLIENT_ID), appId: String(env.AGENTBASE_GITHUB_APP_ID), slug: String(env.AGENTBASE_GITHUB_APP_SLUG),
      web: String(env.AGENTBASE_GITHUB_UPSTREAM), api: String(env.AGENTBASE_GITHUB_API_UPSTREAM),
    }) : undefined,
  };
}
