// P15.2 D12: the definitions are checked as a set, and the core names no connector. These tests run over every registered definition, so a
// new connector is held to the same rules without a test of its own.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { ConnectorDefinition, type Definition } from "./definition.ts";
import { envRules } from "./config.ts";
import { checkDefinition, registry } from "./registry.ts";
import { compileRoutes, findRoute } from "./match.ts";
import { checkShape } from "./refuse.ts";
import { createGateway } from "./core.ts";
import { defineConnector } from "./definition.ts";
import { z } from "zod";

test("every registered definition parses, passes its checks, and has a unique name (D2, D12.2)", () => {
  assert.ok(registry.length > 0);
  assert.equal(new Set(registry.map((d) => d.name)).size, registry.length);
  for (const def of registry) {
    assert.doesNotThrow(() => ConnectorDefinition.parse(def));
    assert.doesNotThrow(() => checkDefinition(def), def.name);
  }
});

test("no two routes of one connector share a method, path and query (D12.2)", () => {
  for (const def of registry) {
    const keys = def.routes.map((r) => `${r.methods === "*" ? "*" : r.methods.join(",")} ${r.path} ${JSON.stringify(r.query ?? {})}`);
    assert.equal(new Set(keys).size, keys.length, `${def.name} has a duplicate route`);
  }
});

test("a connector with no key proxies nothing: its only route is its internal path, which is never matched as a proxied route (docs/tokens-on-demand.md)", () => {
  const github = registry.find((d) => d.name === "github") as Definition;
  assert.equal(github.credential, "none");
  assert.deepEqual(github.routes, [], "git and gh talk to the host directly, so no path is proxied");
  assert.ok(github.internal?.startsWith("/"), "the token path is named");
  assert.equal(findRoute(compileRoutes(github.routes, github.deny), "POST", new URL(`http://gateway${github.internal}`)), null);
});

test("every upstream and host is an env key the definition declares, and every refusal template renders (D6, D7, D12.2)", () => {
  for (const def of registry) {
    for (const key of Object.values(def.upstreams)) assert.ok(key in def.env, `${def.name}: ${key}`);
    if (def.host) assert.ok(def.host in def.env, `${def.name}: ${def.host}`);
    assert.doesNotThrow(() => checkShape({ template: JSON.stringify(def.refusal.body), types: def.refusal.types }), def.name);
  }
});

test("a host's needed keys must be set when the host is, for every role that reads them (D7)", () => {
  const github = registry.find((d) => d.name === "github") as Definition;
  const rules = envRules("proxy", [github]);
  const issues: string[] = [];
  const ctx = { addIssue: (issue: { path?: PropertyKey[] }) => issues.push(String(issue.path?.[0])) } as never;
  rules({ AGENTBASE_GITHUB_URL: "https://github.test" }, ctx);
  assert.deepEqual(issues, ["AGENTBASE_GITHUB_APP_ID", "AGENTBASE_GITHUB_APP_KEY"], "the proxy needs the App's id and key, and no other role's");
});

test("the App's private key is read by the proxy role only (D7, L1)", () => {
  for (const def of registry) {
    const key = def.env.AGENTBASE_GITHUB_APP_KEY;
    if (key) assert.deepEqual(key.roles, ["proxy"]);
  }
});

test("the core names no connector: no file under src/gateway/ carries a registered name or a provider-specific literal (D12.3, G1)", () => {
  // The registry is the one file that names connector folders (D1): it is where a connector is added.
  const names = [...registry.map((d) => d.name), "bitbucket", "x-access-token", "api.github.com", "github.com"];
  const files = readdirSync(new URL(".", import.meta.url)).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && f !== "registry.ts");
  const hits = files.flatMap((file) => {
    const text = readFileSync(new URL(file, import.meta.url), "utf8").toLowerCase();
    return names.filter((name) => text.includes(name)).map((name) => `${file}: ${name}`);
  });
  assert.deepEqual(hits, []);
});

test("every registered connector is static and host-addressed, except the MCP connector, which is user-host on a shared host (P15.2 D2, D11, P15.1 D2)", () => {
  for (const def of registry) {
    assert.equal(def.kind, def.name === "mcp" ? "user-host" : "static", def.name);
    assert.equal(def.addressing, def.name === "mcp" ? "host-and-connection" : "host", def.name);
  }
});

test("a host-and-connection definition names :connection in every route, and a shared host is one connector (D11)", () => {
  const base = {
    name: "shared", host: "SHARED_URL", addressing: "host-and-connection" as const, upstreams: { api: "SHARED_UPSTREAM" },
    routes: [{ methods: ["POST" as const], path: "/shared/x", upstream: "api", operation: "call", auth: "bearer" as const }],
    credential: "sealed" as const, refusal: { body: { error: "{message}" }, types: {} },
    messages: { missing: "m", unreachable: "u" }, connect: "secret" as const, hooks: () => ({}),
    env: { SHARED_URL: { schema: z.string().optional(), roles: ["proxy" as const] }, SHARED_UPSTREAM: { schema: z.string(), roles: ["proxy" as const] } },
  };
  const missing = defineConnector(base);
  assert.throws(() => checkDefinition(missing), /names no :connection/);
  const ok = defineConnector({ ...base, routes: [{ ...base.routes[0]!, path: "/shared/:connection" }] });
  assert.doesNotThrow(() => checkDefinition(ok));
  const twin = defineConnector({ ...ok, name: "twin", env: ok.env, upstreams: ok.upstreams });
  const cfg = { SHARED_URL: "https://shared.test", SHARED_UPSTREAM: "https://up.test", AGENTBASE_SECRET_KEY: Buffer.alloc(32) };
  assert.throws(() => createGateway(undefined as never, cfg, [ok, twin]), /both name the host/);
});
