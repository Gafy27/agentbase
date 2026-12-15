import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import { Config, loadConfig } from "./config.ts";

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
  assert.equal(cfg.connectors.AGENTBASE_FIRECRAWL_URL, "http://firecrawl.localhost:3001", "firecrawl is served by the gateway by default");
  assert.deepEqual(cfg.ssrf.suffixes, [".localhost", ".internal"]);
  assert.equal(cfg.defaultAgent, "claude-code");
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

// no numeric literal other than 0 and 1, and no URL or path, in src outside config.ts and the tests. Values live in the schema.
const SRC = new URL("./", import.meta.url);
const files = (dir: URL): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const url = new URL(`${e.name}${e.isDirectory() ? "/" : ""}`, dir);
    return e.isDirectory() ? files(url) : e.name.endsWith(".ts") && !e.name.endsWith(".test.ts") && e.name !== "config.ts" ? [url.pathname] : [];
  });

// Marked todo until the existing literals move into the schema; drop the option then, so it fails on any new one.
test("no literal value outside the config schema", { todo: "existing literals not yet moved into config.ts (docs/HARDCODING_AUDIT.md)" }, () => {
  const hits: string[] = [];
  const NUMBER = /(?<![\w.$])(?!0\b|1\b)\d+(?:_\d+)*(?![\w.])/; // $2 is an SQL placeholder, not a value
  const URL_OR_PATH = /["'`](?:https?:\/\/|\/|~\/)[^"'`]*["'`]/; // relative imports are not paths
  for (const file of files(SRC)) {
    readFileSync(file, "utf8").split("\n").forEach((line, i) => {
      if (/^\s*(\/\/|\*|\/\*|import\b|export \{|export \*)/.test(line)) return;
      if (NUMBER.test(line) || URL_OR_PATH.test(line)) hits.push(`${relative(SRC.pathname, file)}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(hits, []);
});
