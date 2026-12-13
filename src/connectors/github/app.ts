// GitHub's App: the JWT the App signs with its key, and the installation tokens minted for a scope (P12.1 D5, D6). Every call goes to
// a configured address, so tests can stand in for GitHub.

import { createSign } from "node:crypto";
import { z } from "zod";

export type Fetch = typeof fetch;

/** The App's JWT lives for this long, counted from a minute before now to allow for clock skew (GitHub's limit is ten minutes). */
const JWT_SKEW_S = 60;
const JWT_LIFE_S = 600;
const API_VERSION = "2022-11-28";
const USER_AGENT = "agentbase";
/** The permissions a coding agent needs (D5): contents for git, pull requests and issues. */
const PERMISSIONS = ["contents", "pull_requests", "issues"] as const;

/** A GitHub refusal: the installation is gone, suspended, or outside what the App may do. */
export class GitHubRefused extends Error {}

const b64 = (text: string) => Buffer.from(text).toString("base64url");

/** D6: the App signs a short JWT with its private key. This is the only use of the key. */
export function appJwt(appId: string, pem: string, now = Date.now()): string {
  const iat = Math.floor(now / 1000) - JWT_SKEW_S;
  const body = `${b64(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64(JSON.stringify({ iat, exp: iat + JWT_LIFE_S, iss: appId }))}`;
  return `${body}.${createSign("RSA-SHA256").update(body).sign(pem).toString("base64url")}`;
}

export const RepositoryRef = z.object({ id: z.number().int(), full_name: z.string() });
export type RepositoryRef = z.infer<typeof RepositoryRef>;

/** D6: what one token may touch. Repository ids come from the connection and the agent file; access is read or write. */
export const Scope = z.object({
  repositories: z.array(RepositoryRef).min(1),
  access: z.enum(["read", "write"]),
});
export type Scope = z.infer<typeof Scope>;

const Minted = z.object({
  token: z.string().min(1),
  expires_at: z.string(),
  /** What GitHub actually granted: its permissions, and the repositories it names (D6). */
  permissions: z.record(z.string(), z.string()).default({}),
  repositories: z.array(z.object({ full_name: z.string() })).default([]),
});
export type Minted = z.infer<typeof Minted>;
export const Installation = z.object({ id: z.number().int(), app_id: z.number().int(), account: z.object({ login: z.string() }) });

export interface AppConfig { appId: string; pem: string; api: string; fetch: Fetch }

export const headers = (token: string, extra: Record<string, string> = {}) => ({
  authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": API_VERSION, "user-agent": USER_AGENT, ...extra,
});
export const USER_AGENT_HEADER = { "user-agent": USER_AGENT };

/**
 * Mints an installation token narrowed to the named repositories and to one access level. GitHub does the narrowing: the request names
 * the repositories and the permissions, and the answer says what was granted. The App's own permissions are the ceiling; a permission is
 * only ever asked for at the access level, so nothing is added beyond the App's set. Tokens are not cached: each request mints one, so a
 * session of any length gets a fresh token when it needs one (no renewal loop, and no long-lived secret on the box).
 */
export async function mintToken(app: AppConfig, installation: number, scope: Scope, names: string[]): Promise<Minted> {
  return mintWith(app, installation, names, Object.fromEntries(PERMISSIONS.map((p) => [p, scope.access])));
}

async function mintWith(app: AppConfig, installation: number, names: string[], permissions: Record<string, string>): Promise<Minted> {
  const res = await app.fetch(new URL(`/app/installations/${installation}/access_tokens`, app.api), {
    method: "POST",
    headers: headers(appJwt(app.appId, app.pem), { "content-type": "application/json" }),
    body: JSON.stringify({ repositories: names, permissions }),
  });
  if (!res.ok) throw new GitHubRefused(`GitHub refused installation ${installation} (${res.status})`);
  return Minted.parse(await res.json());
}

/** The rulesets agentbase keeps on each bound repository. A name is how a later bind finds and updates its own ruleset. */
export const RULESET_DEFAULT = "agentbase: default branch";
export const RULESET_OTHERS = "agentbase: other branches are read-only";

/**
 * The default branch: no deletion, no non-fast-forward, and every change to it goes through a pull request. The approval count is zero, so
 * a pull request needs no reviewer. No bypass actors: not even the App can push to the default branch directly.
 */
export const defaultBranchRuleset = () => ({
  name: RULESET_DEFAULT,
  target: "branch",
  enforcement: "active",
  conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
  bypass_actors: [],
  rules: [
    { type: "deletion" },
    { type: "non_fast_forward" },
    {
      type: "pull_request",
      parameters: {
        required_approving_review_count: 0, dismiss_stale_reviews_on_push: false, require_code_owner_review: false,
        require_last_push_approval: false, required_review_thread_resolution: false, allowed_merge_methods: ["merge", "squash", "rebase"],
      },
    },
  ],
});

/**
 * The agent's branch prefix, enforced by GitHub rather than by agentbase: no branch outside `agentbase/**` can be updated, by anyone, the
 * App included. A token has no branch dimension, so this is the only place the prefix can be kept. The default branch is left to the
 * ruleset above, and the agent's own branches stay writable.
 */
export const otherBranchesRuleset = () => ({
  name: RULESET_OTHERS,
  target: "branch",
  enforcement: "active",
  conditions: { ref_name: { include: ["~ALL"], exclude: ["refs/heads/agentbase/**", "~DEFAULT_BRANCH"] } },
  bypass_actors: [],
  rules: [{ type: "update" }],
});

export const agentbaseRulesets = () => [defaultBranchRuleset(), otherBranchesRuleset()];

/**
 * Creates or updates agentbase's rulesets on one repository. It needs the App's administration permission (granted in the App's
 * settings). A refusal throws GitHubRefused with GitHub's reason, so a bind can fail with it.
 */
export async function ensureRulesets(app: AppConfig, installation: number, fullName: string): Promise<void> {
  const [owner, repo] = fullName.split("/");
  const minted = await mintWith(app, installation, [repo!], { administration: "write", metadata: "read" });
  try {
    const base = `/repos/${owner}/${repo}/rulesets`;
    const list = await app.fetch(new URL(base, app.api), { headers: headers(minted.token) });
    if (!list.ok) throw new GitHubRefused(`GitHub would not list the rulesets of ${fullName} (${list.status}): ${await reason(list)}`);
    const existing = z.array(z.object({ id: z.number().int(), name: z.string() })).parse(await list.json());
    for (const ruleset of agentbaseRulesets()) {
      const found = existing.find((r) => r.name === ruleset.name);
      const res = await app.fetch(new URL(found ? `${base}/${found.id}` : base, app.api), {
        method: found ? "PUT" : "POST",
        headers: headers(minted.token, { "content-type": "application/json" }),
        body: JSON.stringify(ruleset),
      });
      if (!res.ok) throw new GitHubRefused(`GitHub would not create the "${ruleset.name}" ruleset on ${fullName} (${res.status}): ${await reason(res)}`);
    }
  } finally {
    await revokeToken(app, minted.token).catch(() => undefined);
  }
}

/** GitHub's own message for a refusal, when it gives one. */
const reason = async (res: Response): Promise<string> => (await res.json().catch(() => ({})) as { message?: string }).message ?? "no reason given";

/** Revokes an installation token, so a session's access ends with the session (the token authenticates its own revocation). */
export async function revokeToken(app: AppConfig, token: string): Promise<void> {
  const res = await app.fetch(new URL("/installation/token", app.api), { method: "DELETE", headers: headers(token) });
  if (!res.ok && res.status !== 401) throw new GitHubRefused(`GitHub did not revoke the token (${res.status})`);
}
