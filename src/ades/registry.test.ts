import assert from "node:assert/strict";
import { test } from "node:test";
import { Config } from "../config.ts";
import { settingsOf } from "./core.ts";
import { ADES, AdeKind, PAIR_ADES, PairAdeName, pairAdeNamed, relayHubsOf, TERMINAL_ADES, terminalAdeNamed } from "./registry.ts";
import { TerminalAde } from "./terminal.ts";
import { t3Relay } from "./t3/settings.ts";

const key = Buffer.alloc(32);

test("every ADE is one of the kinds the registry knows, and no two share a name", () => {
  assert.deepEqual([...new Set(ADES.map((a) => AdeKind.parse(a.kind)))].sort(), ["pair", "terminal"]);
  const names = ADES.map((a) => a.name);
  assert.equal(new Set(names).size, names.length);
  for (const name of names) assert.match(name, /^[a-z0-9-]+$/);
  assert.throws(() => AdeKind.parse("host"), "a kind that is not built is refused");
});

test("the paired apps are T3 Code and Orca; the terminal ADEs are Herdr and Amp, each a validated definition", () => {
  assert.deepEqual(PAIR_ADES.map((a) => a.name), ["t3", "orca"]);
  assert.deepEqual(TERMINAL_ADES.map((a) => a.name), ["herdr", "amp"]);
  for (const def of TERMINAL_ADES) assert.deepEqual(TerminalAde.parse(def), def);
  assert.throws(() => TerminalAde.parse({ name: "x", label: "X", kind: "terminal", install: "true", launch: "x", extra: 1 }), "an unknown key is refused");
  assert.throws(() => TerminalAde.parse({ name: "Bad Name", label: "X", kind: "terminal", install: "true", launch: "x" }), "a name with capitals is refused");
});

test("an ADE is found by name within its kind, and an unknown name lists the ones there are", () => {
  assert.equal(pairAdeNamed("t3").kind, "pair");
  assert.throws(() => pairAdeNamed("herdr"), /no paired ADE named herdr: the ones there are t3, orca/);
  assert.equal(terminalAdeNamed("amp").name, "amp");
  assert.throws(() => terminalAdeNamed("t3"), /the ones there are herdr, amp/);
  assert.equal(PairAdeName.safeParse("t3").success, true);
  assert.equal(PairAdeName.safeParse("herdr").success, false, "a route that pairs an app takes no terminal ADE");
});

test("a paired app starts from its defaults, and a person's block in config overrides them", () => {
  const t3 = pairAdeNamed("t3");
  const base = settingsOf(t3, Config.parse({}));
  assert.equal(base.port, 3774);
  assert.equal(base.prefix, "/opt/t3");
  assert.equal(settingsOf(t3, Config.parse({ ades: { t3: { port: 3900 } } })).port, 3900);
  assert.throws(() => settingsOf(t3, Config.parse({ ades: { t3: { port: 70000 } } })), "a port past 65535 is refused");
});

test("a relay is made only for a paired app that has one, and its block is checked when it is made", () => {
  assert.deepEqual([...relayHubsOf(Config.parse({}), key).keys()], ["t3"]);
  assert.throws(() => t3Relay(Config.parse({ ades: { t3: { relay: { pingMs: 5000, silenceMs: 1000 } } } })), "silenceMs must be longer than pingMs");
  assert.throws(() => relayHubsOf(Config.parse({ ades: { t3: { relay: { pingMs: 5000, silenceMs: 1000 } } } }), key), "a bad relay block stops the server at start");
});
