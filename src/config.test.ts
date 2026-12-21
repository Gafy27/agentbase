import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import { checkConfigMode, Config, loadConfig } from "./config.ts";

const withFile = (mode: number, body: object, run: (path: string) => void) => {
  const dir = mkdtempSync(join(tmpdir(), "agentbase-config-"));
  try {
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify(body), { mode });
    chmodSync(path, mode);
    run(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test("an empty object parses to the defaults", () => {
  const cfg = Config.parse({});
  assert.equal(cfg.host, "127.0.0.1");
  assert.equal(cfg.port, 3000);
  assert.equal(cfg.dbFile, join(cfg.dataDir, "agentbase.db"));
  assert.equal(cfg.token, undefined);
  assert.equal(cfg.composio.baseUrl, "https://backend.composio.dev", "the Composio API is the SDK's own by default");
  assert.equal(cfg.composio.serverName, "composio");
  assert.equal(cfg.defaultAgent, undefined, "unset: the server uses the agents registry's default");
});

test("AGENTBASE_HOME moves the data directory, and the database with it", () => {
  const before = process.env.AGENTBASE_HOME;
  process.env.AGENTBASE_HOME = "/srv/agentbase";
  try {
    const cfg = Config.parse({});
    assert.equal(cfg.dataDir, "/srv/agentbase");
    assert.equal(cfg.dbFile, join("/srv/agentbase", "agentbase.db"));
  } finally {
    if (before === undefined) delete process.env.AGENTBASE_HOME;
    else process.env.AGENTBASE_HOME = before;
  }
});

test("config.example.json lists every default the schema fills in", () => {
  const example = JSON.parse(readFileSync(new URL("../config.example.json", import.meta.url), "utf8"));
  const { dataDir: _d, dbFile: _f, token: _t, sealKey: _s, ...defaults } = Config.parse({});
  assert.deepEqual(Config.parse(example), Config.parse({}), "the example parses to the defaults");
  assert.deepEqual(example, JSON.parse(JSON.stringify(defaults)), "regenerate config.example.json when a default changes (docs/configuration.md)");
});

test("a bad port is rejected", () => {
  assert.throws(() => Config.parse({ port: 0 }));
  assert.throws(() => Config.parse({ port: 70000 }));
  assert.throws(() => Config.parse({ port: "3000" }));
});

test("a config file looser than 0600 is refused", () => {
  withFile(0o644, { port: 4000 }, (path) => assert.throws(() => loadConfig(path), /must be 0600/));
});

test("a 0600 config file loads", () => {
  withFile(0o600, { port: 4000 }, (path) => assert.equal(loadConfig(path).port, 4000));
});

test("on Windows the mode check is skipped: Node reports 0666 for a writable file there", () => {
  withFile(0o666, { port: 4000 }, (path) => {
    assert.doesNotThrow(() => checkConfigMode(path, "win32"));
    assert.throws(() => checkConfigMode(path, "linux"), /must be 0600/);
  });
});

// no numeric literal other than 0 and 1, and no URL or path, in src outside config.ts and the tests. Values live in the schema.
const SRC = new URL("./", import.meta.url);
const files = (dir: URL): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const url = new URL(`${e.name}${e.isDirectory() ? "/" : ""}`, dir);
    return e.isDirectory() ? files(url) : e.name.endsWith(".ts") && !e.name.endsWith(".test.ts") && e.name !== "config.ts" ? [url.pathname] : [];
  });

// Marked todo until the existing literals move into the schema; drop the option then, so it fails on any new one.
test("no hardcoded value outside the config schema and the code that owns it (docs/HARDCODING_AUDIT.md)", async () => {
  const { SANDBOX_LIST } = await import("./sandbox/index.ts");
  const { AGENT_LIST } = await import("./agents/registry.ts");
  const { gitProviders } = await import("./connectors/git/registry.ts");
  const { registry } = await import("./connectors/registry.ts");
  const { ADES } = await import("./ades/registry.ts");
  const { profiles, DEFAULT_PROFILE } = await import("./acp/profiles/index.ts");
  // Every name a registry holds. Only its own folder (src/sandbox/<name>/, src/agents/<name>/, ...) or its registry may quote it.
  const names = new Set([
    ...SANDBOX_LIST.map((p) => p.name), ...AGENT_LIST.map((a) => a.name), ...gitProviders.map((p) => p.id), ...registry.map((d) => d.name),
    ...ADES.map((d) => d.name), ...profiles.map((p) => p.id).filter((id) => id !== DEFAULT_PROFILE),
  ]);
  // The shared catalogs both hosts read (src/agents/catalog.ts, src/agents/login-shapes.ts, src/connectors/fields.ts) are registries too: the Worker cannot import a host
  // folder, so the names and fields the API lists live here, and only here.
  const registries = new Set(["sandbox/index.ts", "agents/registry.ts", "agents/catalog.ts", "agents/login-shapes.ts", "connectors/git/registry.ts", "connectors/registry.ts", "connectors/fields.ts", "ades/registry.ts", "acp/profiles/index.ts"]);
  const owns = (file: string, name: string) => file.split("/").some((part) => part === name || part === `${name}.ts`);
  // A service's own folder holds its addresses and limits; config.ts holds every default a person may change.
  const ownerFile = (file: string) => file === "config.ts" || registries.has(file) || [...names].some((n) => owns(file, n));
  /** What may stay, each with its reason. A line here is a fact, not a setting. */
  const allowed: Record<string, string> = {
    "storage/store.ts: const LEGACY_AGENT = \"claude-code\";": "migration: rows stored before sessions named their agent were Claude Code's",
    "credentials/vault.ts: const IV_BYTES = 12;": "AES-256-GCM's nonce length",
    "credentials/vault.ts: const TAG_BYTES = 16;": "AES-256-GCM's tag length",
    "api/routes.ts: const DAY_MS = 24 * 60 * 60 * 1000;": "a unit conversion",
    "sandbox/port.ts: export const MAX_PORT = 65535;": "the highest TCP port, a fact of the protocol rather than a setting",
    "ades/t3/index.ts: const T3_SCHEME = \"t3code\";": "T3 Code's pairing link scheme, which the desktop app opens; the ACP client profile t3code is a different thing with the same name",
  };
  const LOCAL = /^https?:\/\/(?:127\.0\.0\.1|localhost|gateway|\$\{)/; // loopback, a URL-parse base, or an address built from config
  const rules: [string, (code: string, file: string) => boolean][] = [
    ["url", (code, file) => !ownerFile(file) && [...code.matchAll(/https?:\/\/[^\s"'`]*/g)].some((m) => !LOCAL.test(m[0]))],
    ["host", (code, file) => !ownerFile(file) && /["'`][^"'`]*\b[a-z0-9-]+\.(?:com|org|dev|io|ai|net|app)\b/.test(code)],
    ["name", (code, file) => !registries.has(file) && [...names].some((n) => !owns(file, n) && new RegExp(`["'\${B}]${n}["'\${B}]`).test(code))],
    ["tunable", (code, file) => file !== "config.ts" && /\b[A-Z_]*(?:MS|SECONDS|MINUTES|TIMEOUT|RETRIES|PORT|LIMIT|BYTES)\s*=\s*\d/.test(code)],
  ];
  const hits: string[] = [];
  const used = new Set<string>();
  for (const path of files(SRC)) {
    const file = relative(SRC.pathname, path);
    // A generated module holds text copied from a file that owns its values (scripts/sync-ade-scripts.mjs), so it is not scanned.
    if (file.endsWith(".generated.ts")) continue;
    readFileSync(path, "utf8").split("\n").forEach((line, i) => {
      const t = line.trim();
      if (/^(\/\/|\*|\/\*|import\b|export \{|export \*)/.test(t)) return;
      const code = t.replace(/\s\/\/ .*$/, "");
      const key = `${file}: ${t}`;
      if (key in allowed) {
        used.add(key);
        return;
      }
      for (const [rule, hit] of rules) if (hit(code, file)) hits.push(`${rule} ${file}:${i + 1}: ${t}`);
    });
  }
  assert.deepEqual(hits, [], "a value hardcoded outside its owner: move it to config.ts or the owning folder");
  assert.deepEqual(Object.keys(allowed).filter((k) => !used.has(k)), [], "an allowlist entry no longer matches a line: remove it");
});
