// The import rule of the API (src/ports.ts): the route layer reaches no host module, so the same code can run where node:http,
// node:fs, ws and node:sqlite do not exist. Host code lives in the adapters (src/adapters, src/api/server.ts). This test follows the
// runtime imports (type-only imports are erased) from the route table, and fails when a host module is reached from a file that is not
// listed in HOST_DEBT. Each listed file is one the API still reaches through a host module; the list shrinks as each one moves behind a port, and
// the test fails on a listed file that no longer reaches one, so the list cannot go stale.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = fileURLToPath(new URL(".", import.meta.url));
const ENTRY = resolve(SRC, "api/routes.ts");
const HOST = /^(node:(http|https|sqlite|fs|fs\/promises|child_process|os|net|tls|dns|stream|worker_threads)|ws|cloudflare:.*)$/;

/** Files the route layer reaches through a host module, by the host modules they name. Remove an entry when its file stops doing so. */
const HOST_DEBT: Record<string, string> = {
  "ades/orca/index.ts": "node:child_process, node:fs/promises, node:os",
  "ades/t3/index.ts": "node:child_process, node:fs/promises, node:os",
  "ades/t3/relay/hub.ts": "node:fs/promises",
  "ades/t3/relay/relay.ts": "node:http, ws",
  "agent/approvals.ts": "node:fs",
  "agents/claude-code/login.ts": "node:child_process, node:fs, node:os",
  "agents/codex/login.ts": "node:fs, node:os",
  "agents/grok/login.ts": "node:fs, node:os",
  "agents/seed.ts": "node:fs",
  "config.ts": "node:fs, node:os",
  "sandbox/daytona/driver.ts": "node:fs, node:os",
  "sandbox/provision.ts": "node:fs",
  "session/terminal.ts": "ws",
  "storage/store.ts": "node:fs (the schema file, read by migrate)",
};

/** The runtime module specifiers of one file: every import and re-export except `import type` and `export type`. */
function runtimeSpecifiers(file: string): string[] {
  const source = readFileSync(file, "utf8");
  const specifiers: string[] = [];
  for (const m of source.matchAll(/^\s*(?:import|export)\s+(?!type\s)[^'";]*?\bfrom\s*["']([^"']+)["']|^\s*import\s*["']([^"']+)["']/gm)) {
    specifiers.push(m[1] ?? m[2]!);
  }
  return specifiers;
}

/** The host modules each file reachable from `entry` imports at runtime, keyed by the file's path under src/. */
function hostReach(entry: string): Map<string, string[]> {
  const seen = new Set<string>();
  const reach = new Map<string, string[]>();
  const visit = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const spec of runtimeSpecifiers(file)) {
      if (HOST.test(spec)) {
        const key = relative(SRC, file);
        reach.set(key, [...(reach.get(key) ?? []), spec]);
      } else if (spec.startsWith(".")) {
        const target = resolve(dirname(file), spec);
        if (existsSync(target)) visit(target);
      }
    }
  };
  visit(entry);
  return reach;
}

test("the route layer reaches a host module only from the files listed as debt, and each listed file still does", () => {
  const reach = hostReach(ENTRY);
  const reaching = [...reach.keys()].sort();
  const listed = Object.keys(HOST_DEBT).sort();
  const added = reaching.filter((file) => !(file in HOST_DEBT));
  const fixed = listed.filter((file) => !reach.has(file));
  assert.deepEqual(added, [], `new host import reached from the API: ${added.map((f) => `${f} (${reach.get(f)?.join(", ")})`).join("; ")}`);
  assert.deepEqual(fixed, [], `no longer reaches a host module: remove it from HOST_DEBT: ${fixed.join(", ")}`);
});

test("routes.ts itself names no host module", () => {
  const direct = runtimeSpecifiers(ENTRY).filter((spec) => HOST.test(spec));
  assert.deepEqual(direct, []);
});
