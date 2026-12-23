// The contract module on its own: a reply is parsed before it is sent, a request is matched to one route, and a route's shape refuses what
// its request must not carry.

import { test } from "node:test";
import assert from "node:assert/strict";
import { contract, respond, routeKey, type Key } from "./routes.ts";
import { MachineCreate } from "./machines.ts";
import { NOT_AVAILABLE } from "./errors.ts";

test("every route has a method and a path, and the key is unique", () => {
  const keys = Object.keys(contract) as Key[];
  assert.equal(new Set(keys).size, keys.length);
  for (const key of keys) assert.match(key, /^(GET|POST|DELETE) \/\S*$/);
});

test("routeKey matches a method and a path to its route, with the named parameter", () => {
  assert.deepEqual(routeKey("GET", "/machines/dev"), { key: "GET /machines/:id", params: { id: "dev" } });
  assert.deepEqual(routeKey("POST", "/connections/sign-ins/abc"), { key: "POST /connections/sign-ins/:id", params: { id: "abc" } });
  assert.deepEqual(routeKey("POST", "/connections/github/sign-in"), { key: "POST /connections/:id/sign-in", params: { id: "github" } });
  assert.equal(routeKey("PUT", "/machines"), "method-not-allowed");
  assert.equal(routeKey("GET", "/nope"), null);
});

test("respond sends the reply parsed against its shape: a field the shape does not name is not sent", async () => {
  const response = respond("GET /providers", [{ provider: "e2b", name: "default", updated_at: "2026-12-20T00:00:00Z", secret: "leak" }] as never);
  assert.deepEqual(await response.json(), [{ provider: "e2b", name: "default", updated_at: "2026-12-20T00:00:00Z" }]);
});

test("respond refuses a reply that does not match its shape", () => {
  assert.throws(() => respond("GET /providers", [{ provider: "e2b" }] as never));
});

test("a 204 route answers with no body, and an empty device poll answers 204", async () => {
  const deleted = respond("DELETE /machines/:id", null as never);
  assert.equal(deleted.status, 204);
  assert.equal(await deleted.text(), "");
  const empty = respond("POST /device/poll", null as never);
  assert.equal(empty.status, 204);
});

test("a machine create refuses a key the shape does not name, so a fixed-size provider gets a 400, not a silent drop", () => {
  assert.equal(MachineCreate.safeParse({ name: "dev", provider: "e2b", cpu: 2 }).success, true, "cpu parses; the host refuses it for e2b");
  assert.equal(MachineCreate.safeParse({ name: "dev", provider: "e2b", bogus: 1 }).success, false);
});

test("the not-available body is one text, the same on every host", () => {
  assert.equal(NOT_AVAILABLE, "not available on this server");
});
