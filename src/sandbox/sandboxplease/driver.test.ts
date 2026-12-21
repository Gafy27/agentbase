// The SandboxPlease driver against a fake API: the calls it makes, and what it keeps. No key and no network are used.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Config } from "../../config.ts";
import { tempDb } from "../../test-db.ts";
import type { SandboxRecord } from "../record.ts";
import type { Driver } from "../adapter.ts";
import { sandboxPleaseDriver } from "./driver.ts";
import { SandboxPleaseError } from "./client.ts";
import { bindLabels } from "./labels.ts";
import { sandboxplease } from "./index.ts";

type Req = { method: string; path: string; body: Record<string, any> | undefined; auth: string | null };
type Answer = [status: number, body?: unknown];

/** Replaces fetch for the test: each request is recorded, and `answer` says what SandboxPlease replies. */
function fakeApi(t: { mock: { method: (...args: any[]) => any } }, answer: (req: Req) => Answer): Req[] {
  const seen: Req[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const req: Req = {
      method: init?.method ?? "GET",
      path: url.pathname,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      auth: new Headers(init?.headers).get("authorization"),
    };
    seen.push(req);
    const [status, body] = answer(req);
    return new Response(body === undefined ? "" : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  });
  return seen;
}

const SPEC: SandboxRecord = { provider: "sandboxplease", cpu: 2, memory_gib: 4, timeout_minutes: 30, image: null, connection: null };
const TAG = "11111111-2222-4333-8444-555555555555";

/** A fresh database for the labels and a driver over it; the config is the defaults. */
function setup() {
  const db = tempDb();
  bindLabels(db);
  const driver = sandboxPleaseDriver(Config.parse({}), "sp-test-key") as Driver;
  return { db, driver };
}

test("a sandbox boots on InstaBox with no snapshot, its steps run in it, and its machine tag is kept here", async (t) => {
  const { db, driver } = setup();
  t.after(() => db.close());
  const seen = fakeApi(t, (req) => {
    if (req.method === "POST" && req.path === "/v1/sandboxes") return [201, { id: "sb-1", status: "running" }];
    if (req.path === "/v1/sandboxes/sb-1/exec") return [200, { exit_code: 0, stdout: "", stderr: "" }];
    if (req.path === "/v1/sandboxes") return [200, { data: [{ id: "sb-1", status: "running" }, { id: "not-ours", status: "paused" }] }];
    return [200, {}];
  });

  const id = await driver.create(SPEC, TAG);
  assert.equal(id, "sb-1");
  const made = seen.find((r) => r.method === "POST" && r.path === "/v1/sandboxes");
  assert.deepEqual(made?.body, { sandbox: "instabox/standard", provider: { only: ["instabox"], allow_fallbacks: false }, timeout: 3600 },
    "the sandbox is the InstaBox base at the spec's size, pinned to InstaBox with no fallback, and no snapshot is named");
  assert.ok(!seen.some((r) => r.path.startsWith("/v1/snapshots") || r.path.endsWith("/snapshot")), "no snapshot is taken or read");

  await driver.prepare!(id, ["echo built"], () => undefined);
  const commands = seen.filter((r) => r.path === "/v1/sandboxes/sb-1/exec").map((r) => r.body?.cmd);
  assert.equal(commands[0], "echo built", "the recipe's step runs first");
  assert.ok(commands.at(-1)!.startsWith("command -v "), "the last command checks the recipe's tools");
  assert.equal(commands.length, 2, "one step, then the tool check");

  const listed = await driver.list();
  assert.deepEqual(listed, [
    { id: "sb-1", tags: { agentbase_machine: TAG }, state: "running" },
    { id: "not-ours", tags: {}, state: "paused" },
  ], "the tag comes back from the database; a sandbox without one is listed with no tag");
});

test("a template the caller named boots in its place, at the spec's size", async (t) => {
  const { db, driver } = setup();
  t.after(() => db.close());
  const seen = fakeApi(t, () => [201, { id: "sb-3", status: "running" }]);
  await driver.create({ ...SPEC, image: "my-template" }, TAG);
  assert.deepEqual(seen[0]?.body, { sandbox: "instabox/standard", provider: { only: ["instabox"], allow_fallbacks: false }, template: "my-template", timeout: 3600 });
});

test("a command that fails throws with its output, and a sandbox the provider no longer has is gone", async (t) => {
  const { db, driver } = setup();
  t.after(() => db.close());
  fakeApi(t, (req) => {
    if (req.path === "/v1/sandboxes/sb-2/exec") return [200, { exit_code: 2, stdout: "", stderr: "boom" }];
    if (req.method === "DELETE") return [404, { error: { code: "unknown_sandbox", message: "no such sandbox" } }];
    return [200, {}];
  });
  await assert.rejects(driver.exec("sb-2", "false"), /exited 2: boom/);
  const gone = await driver.destroy("sb-2").catch((err: unknown) => err);
  assert.ok(gone instanceof SandboxPleaseError);
  assert.equal(driver.isGone(gone), true, "a 404 means the sandbox is gone");
});

test("a port is published at the URL SandboxPlease gives for it", async (t) => {
  const { db, driver } = setup();
  t.after(() => db.close());
  const seen = fakeApi(t, () => [200, { url: "https://sb-4-3000.sandboxplease.example" }]);
  assert.deepEqual(await driver.publishPort!("sb-4", 3000), { url: "https://sb-4-3000.sandboxplease.example", port: 3000 });
  assert.equal(seen[0]?.path, "/v1/sandboxes/sb-4/ports/3000");
  assert.equal(seen[0]?.method, "GET");
});

test("the key is checked with GET /v1/key, sent as a bearer token", async (t) => {
  const seen = fakeApi(t, () => [200, { name: "test", balance_usd: 1.5 }]);
  await sandboxplease.check("sp-test-key");
  assert.equal(seen.at(-1)?.path, "/v1/key");
  assert.equal(seen.at(-1)?.auth, "Bearer sp-test-key");
});
