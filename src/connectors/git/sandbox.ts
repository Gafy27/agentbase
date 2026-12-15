// Shared sandbox credential injection for every git provider. Builds one helper, one cache dir, git config, and optional CLI wrappers.
// No provider-specific host or username appears here; those come from GitProvider.

import type { SandboxFile } from "../../gateway/definition.ts";
import type { GitCacheEntry, GitProvider } from "./provider.ts";

export const HELPER_DIR = "/tmp/agentbase/bin";
export const GIT_HELPER = `${HELPER_DIR}/git-credential-agentbase`;
export const GIT_SYSTEM_CONFIG = "/etc/gitconfig";
export const CACHE_DIR = "/tmp/agentbase/cache/git";

/** One connected provider ready to place in the sandbox. */
export interface GitBinding {
  provider: GitProvider;
  token: string;
  details?: unknown;
}

/**
 * git's credential helper. Reads every JSON entry under the cache dir (one per provider).
 * `get` answers for a matching host; `token <id>` prints that provider's token for a CLI wrapper; store/erase keep nothing.
 */
export const GIT_HELPER_SOURCE = `#!/usr/bin/env node
// git-credential-agentbase: multi-provider credential helper (src/connectors/git/).
const CACHE_DIR = process.env.AGENTBASE_GIT_CACHE_DIR || ${JSON.stringify(CACHE_DIR)};
const op = process.argv[2];
const fail = (message, status = 1) => { process.stderr.write(\`git-credential-agentbase: \${message}\\n\`); process.exit(status); };

const fs = require("node:fs");
const path = require("node:path");

const readEntries = () => {
  try {
    return fs.readdirSync(CACHE_DIR).filter((name) => name.endsWith(".json")).map((name) => {
      try { return JSON.parse(fs.readFileSync(path.join(CACHE_DIR, name), "utf8")); } catch { return null; }
    }).filter(Boolean);
  } catch { return []; }
};

if (op === "store" || op === "erase") {
  // Nothing is kept: tokens are the launch's, and git never writes a credential anywhere.
} else if (op === "token") {
  const id = process.argv[3];
  if (!id) fail("usage: git-credential-agentbase token <provider>", 2);
  const entry = readEntries().find((e) => e.id === id);
  if (!entry || !entry.token) fail(\`no \${id} token is set for this session\`);
  process.stdout.write(entry.token);
} else if (op === "get") {
  const input = fs.readFileSync(0, "utf8");
  const fields = Object.fromEntries(input.split("\\n").filter(Boolean).map((line) => {
    const at = line.indexOf("=");
    return [line.slice(0, at), line.slice(at + 1)];
  }));
  if (!fields.host || !fields.path) process.exit(0);
  // AGENTBASE_GIT_HOST remaps the first host of every entry (tests point the helper at a local stand-in).
  const host = fields.host;
  const remap = process.env.AGENTBASE_GIT_HOST;
  const entry = readEntries().find((e) => {
    const hosts = Array.isArray(e.hosts) ? e.hosts : [];
    if (remap && hosts[0] && host === remap) return true;
    return hosts.includes(host);
  });
  if (!entry) process.exit(0);
  if (!entry.token) fail(\`no \${entry.id} token is set for this session\`);
  process.stdout.write(\`username=\${entry.username}\\npassword=\${entry.token}\\n\`);
} else {
  fail("usage: git-credential-agentbase get|store|erase|token <provider>", 2);
}
`;

function cachePath(id: string): string {
  return `${CACHE_DIR}/${id}.json`;
}

function gitConfigForHosts(hosts: string[]): string {
  const sections = hosts.map((host) => `[credential "https://${host}"]
	helper =
	helper = ${GIT_HELPER}
	useHttpPath = true
`);
  return `# Git credentials for every shell (src/connectors/git/). Helper by absolute path; no token is here.
${sections.join("\n")}`;
}

/** Environment: one GIT_CONFIG_* block covering every host of every binding. No token is in it. */
export function sandboxEnv(bindings: GitBinding[]): Record<string, string> {
  const hosts = bindings.flatMap((b) => b.provider.hosts(b.details));
  const env: Record<string, string> = { GIT_TERMINAL_PROMPT: "0" };
  // Reset image/provider helpers (boxd's github.com helper included), then ours. An empty helper clears the list so far.
  let n = 0;
  env[`GIT_CONFIG_KEY_${n}`] = "credential.helper";
  env[`GIT_CONFIG_VALUE_${n}`] = "";
  n += 1;
  for (const host of hosts) {
    env[`GIT_CONFIG_KEY_${n}`] = `credential.https://${host}.helper`;
    env[`GIT_CONFIG_VALUE_${n}`] = "";
    n += 1;
    env[`GIT_CONFIG_KEY_${n}`] = `credential.https://${host}.helper`;
    env[`GIT_CONFIG_VALUE_${n}`] = GIT_HELPER;
    n += 1;
    env[`GIT_CONFIG_KEY_${n}`] = `credential.https://${host}.useHttpPath`;
    env[`GIT_CONFIG_VALUE_${n}`] = "true";
    n += 1;
  }
  env.GIT_CONFIG_COUNT = String(n);
  return env;
}

/** Cache files (owner-only), the shared helper, and CLI wrappers under the helper dir (no root needed). */
export function sandboxFiles(bindings: GitBinding[]): { files: SandboxFile[]; path: string[] } {
  if (bindings.length === 0) return { files: [], path: [] };
  const files: SandboxFile[] = [
    { path: GIT_HELPER, content: GIT_HELPER_SOURCE, mode: "755" },
  ];
  for (const b of bindings) {
    const entry: GitCacheEntry = b.provider.cacheEntry(b.token, b.details);
    files.push({ path: cachePath(entry.id), content: JSON.stringify(entry), mode: "600" });
    if (b.provider.cli) {
      files.push({
        path: `${HELPER_DIR}/${b.provider.cli.name}`,
        content: b.provider.cli.wrapperSource(GIT_HELPER),
        mode: "755",
      });
    }
  }
  // Helper dir first on PATH so `gh` is ours even when /etc could not be written (boxd without root).
  return { files, path: [HELPER_DIR] };
}

/** System gitconfig and CLI wrappers under /usr/local/bin, placed as root when the sandbox allows it. */
export function systemFiles(bindings: GitBinding[]): SandboxFile[] {
  if (bindings.length === 0) return [];
  const hosts = bindings.flatMap((b) => b.provider.hosts(b.details));
  const files: SandboxFile[] = [
    { path: GIT_SYSTEM_CONFIG, content: gitConfigForHosts(hosts), mode: "644" },
  ];
  for (const b of bindings) {
    if (!b.provider.cli) continue;
    files.push({
      path: b.provider.cli.binary,
      content: b.provider.cli.wrapperSource(GIT_HELPER),
      mode: "755",
    });
  }
  return files;
}

/** Assemble env, files, and system files for every git binding in one launch. */
export function assembleGitSandbox(bindings: GitBinding[]): {
  env: Record<string, string>;
  files: SandboxFile[];
  path: string[];
  systemFiles: SandboxFile[];
} {
  const placed = sandboxFiles(bindings);
  return {
    env: sandboxEnv(bindings),
    files: placed.files,
    path: placed.path,
    systemFiles: systemFiles(bindings),
  };
}
