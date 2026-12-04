// GitHub's hooks (P15.2 D5): the token a route is given, the repositories a connection covers, the sandbox's git and gh settings, and the
// device flow. Built with the env of the process that runs them, so a process sees only the keys it may read (D7).

import { z } from "zod";
import { ConnectorRefused, type Env, type Hooks, type ToolConnection } from "../../gateway/definition.ts";
import { GitHubRefused, minter, RepositoryRef, Scope } from "./app.ts";
import { deviceFlow } from "./device.ts";

const REPO_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** The agent file's entry for GitHub: the repositories wanted, and the access asked for (read unless the agent asks for write). */
export const GitHubOptions = z.strictObject({
  repositories: z.union([z.literal("*"), z.array(z.string().regex(REPO_NAME, "must be owner/name")).min(1)]),
  access: z.enum(["read", "write"]).default("read"),
});

const trimSlash = (url: string) => url.replace(/\/$/, "");
const Details = z.object({ installation_id: z.coerce.number().int(), repositories: z.array(RepositoryRef) });

export function githubHooks(env: Env): Hooks {
  const app = env.AGENTBASE_GITHUB_APP_ID && env.AGENTBASE_GITHUB_APP_KEY
    ? minter({ appId: String(env.AGENTBASE_GITHUB_APP_ID), pem: String(env.AGENTBASE_GITHUB_APP_KEY), api: String(env.AGENTBASE_GITHUB_API_UPSTREAM), fetch })
    : null;
  const web = String(env.AGENTBASE_GITHUB_UPSTREAM);

  return {
    async mint(caller) {
      const details = Details.safeParse(caller.details);
      const scope = Scope.safeParse(caller.scope);
      if (!app || !caller.connection_id || !details.success || !scope.success) throw new ConnectorRefused(401, "the GitHub connection is missing or broken");
      try {
        return { token: await app(details.data.installation_id, scope.data), slot: caller.connection_id };
      } catch (err) {
        if (!(err instanceof GitHubRefused)) throw err;
        throw new ConnectorRefused(401, "the GitHub installation is no longer available: run agentbase connect github", err.message);
      }
    },

    options: (raw) => {
      const parsed = GitHubOptions.parse(raw);
      return parsed.repositories === "*" ? parsed : { ...parsed, repositories: [...parsed.repositories].sort() };
    },

    covers(connection: ToolConnection, raw, inherit) {
      const { repositories: asked, access: wanted } = GitHubOptions.parse(raw);
      const repos = Details.parse(connection.details).repositories;
      const named = asked === "*" ? null : asked.map((name) => name.toLowerCase());
      const covered = named === null ? repos.length > 0 : named.every((name) => repos.some((r) => r.full_name.toLowerCase() === name));
      if (!covered) return { reason: "no connection covers the listed repositories" };
      // The connection is the ceiling: a write request needs a connection that allows write. An inheriting turn takes the connection's own.
      if (!inherit && wanted === "write" && connection.access !== "write") return { reason: "the connection allows read only and the agent asks for write" };
      const chosen = named === null ? repos : repos.filter((r) => named.includes(r.full_name.toLowerCase()));
      return { scope: { repositories: chosen, access: inherit ? connection.access : wanted } };
    },

    /**
     * D7, D8: git reads its settings from the environment only, so nothing is written to disk. The rewrite sends the web addresses to
     * the gateway, the extra header carries the placeholder as git's basic password, and `gh` treats the gateway as an Enterprise host.
     * The commit's author is the App's bot; the sender is named in a trailer by the harness.
     */
    sandbox({ address, placeholder }) {
      const gateway = new URL(address);
      const basic = Buffer.from(`x-access-token:${placeholder}`).toString("base64");
      const name = `${String(env.AGENTBASE_GITHUB_APP_SLUG)}[bot]`;
      const email = `${String(env.AGENTBASE_GITHUB_BOT_ID)}+${name}@users.noreply.github.com`;
      return {
        GH_HOST: gateway.host, GH_ENTERPRISE_TOKEN: placeholder, GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_COUNT: "2",
        GIT_CONFIG_KEY_0: `url.${gateway.origin}/.insteadOf`, GIT_CONFIG_VALUE_0: `${trimSlash(web)}/`,
        GIT_CONFIG_KEY_1: `http.${gateway.origin}/.extraHeader`, GIT_CONFIG_VALUE_1: `Authorization: Basic ${basic}`,
        GIT_AUTHOR_NAME: name, GIT_COMMITTER_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_EMAIL: email,
      };
    },

    // The API runs the device flow with the App's public identity only; it never holds the private key (D7).
    device: env.AGENTBASE_GITHUB_CLIENT_ID ? deviceFlow({
      clientId: String(env.AGENTBASE_GITHUB_CLIENT_ID), appId: String(env.AGENTBASE_GITHUB_APP_ID), slug: String(env.AGENTBASE_GITHUB_APP_SLUG),
      web, api: String(env.AGENTBASE_GITHUB_API_UPSTREAM),
    }) : undefined,
  };
}
