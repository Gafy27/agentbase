// The SandboxPlease driver against a fake API: the calls it makes, and what it keeps. No key and no network are used.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Config } from "../../config.ts";
import { tempDb } from "../../test-db.ts";
import type { SandboxRecord } from "../record.ts";
import type { Driver } from "../adapter.ts";
import type { ImageBuilder } from "../provision.ts";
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
const SIZED = "agentbase-base-2x4";
const TAG = "11111111-2222-4333-8444-555555555555";

/** A fresh database for the labels and a driver over it; the config is the defaults. */
function setup() {
  const db = tempDb();
  bindLabels(db);
  const driver = sandboxPleaseDriver(Config.parse({}), "sp-test-key", "agentbase-base") as Driver & ImageBuilder;
  return { db, driver };
}

test("a sandbox boots from its built image on InstaBox, and its machine tag is kept here", async (t) => {
  const { db, driver } = setup();
  t.after(() => db.close());
  const seen = fakeApi(t, (req) => {
    if (req.method === "POST" && req.path === "/v1/sandboxes" && req.body?.sandbox) return [201, { id: "builder-1", status: "running" }];
    if (req.path === "/v1/sandboxes/builder-1/exec") return [200, { exit_code: 0, stdout: "", stderr: "" }];
    if (req.path === "/v1/sandboxes/builder-1/snapshot") return [200, { id: "snap-1", status: "ready" }];
    if (req.path === "/v1/snapshots/snap-1") return [200, { id: "snap-1", status: "ready" }];
    if (req.method === "POST" && req.path === "/v1/sandboxes") return [201, { id: "sb-1", status: "running" }];
    if (req.path === "/v1/sandboxes") return [200, { data: [{ id: "sb-1", status: "running" }, { id: "not-ours", status: "paused" }] }];
    return [200, {}];
  });

  assert.equal(await driver.hasImage(SIZED), false, "no image before the build");
  await driver.buildImage(SIZED, ["echo built"], () => undefined, { cpu: 2, memory_gib: 4 });
  assert.equal(await driver.hasImage(SIZED), true, "the built image is a ready snapshot");

  const builder = seen.find((r) => r.method === "POST" && r.body?.sandbox);
  assert.deepEqual(builder?.body, { sandbox: "instabox/standard", provider: { only: ["instabox"], allow_fallbacks: false }, timeout: 1800 },
    "the builder is pinned to InstaBox, with no fallback to another provider");

  const id = await driver.create(SPEC, TAG);
  assert.equal(id, "sb-1");
  const made = seen.filter((r) => r.path === "/v1/sandboxes" && r.method === "POST").at(-1);
  assert.deepEqual(made?.body, { from_snapshot: "snap-1", timeout: 1800 }, "the sandbox starts from the snapshot, at its size");

  const listed = await driver.list();
  assert.deepEqual(listed, [
    { id: "sb-1", tags: { agentbase_machine: TAG }, state: "running" },
    { id: "not-ours", tags: {}, state: "paused" },
  ], "the tag comes back from the database; a sandbox without one is listed with no tag");
});

test("a snapshot that has expired is not an image, so it is built again under the same name", async (t) => {
  const { db, driver } = setup();
  t.after(() => db.close());
  const snapshots: Record<string, string> = {};
  let nextSnapshot = "snap-old";
  fakeApi(t, (req) => {
    if (req.method === "POST" && req.body?.sandbox) return [201, { id: "builder-2", status: "running" }];
    if (req.path === "/v1/sandboxes/builder-2/exec") return [200, { exit_code: 0, stdout: "", stderr: "" }];
    if (req.path === "/v1/sandboxes/builder-2/snapshot") {
      snapshots[nextSnapshot] = "ready";
      return [200, { id: nextSnapshot, status: "ready" }];
    }
    if (req.path.startsWith("/v1/snapshots/")) {
      const id = req.path.split("/").at(-1)!;
      return snapshots[id] === undefined ? [404, { error: { code: "unknown_sandbox", message: "no such snapshot" } }] : [200, { id, status: snapshots[id] }];
    }
    return [200, {}];
  });

  await driver.buildImage(SIZED, ["echo one"], () => undefined, { cpu: 2, memory_gib: 4 });
  assert.equal(await driver.hasImage(SIZED), true);
  // the first snapshot expires after seven days: SandboxPlease no longer has it
  delete snapshots["snap-old"];
  assert.equal(await driver.hasImage(SIZED), false, "an expired snapshot is not an image");

  nextSnapshot = "snap-new";
  await driver.buildImage(SIZED, ["echo two"], () => undefined, { cpu: 2, memory_gib: 4 });
  assert.equal(await driver.hasImage(SIZED), true, "the image is built again");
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

test("the key is checked with GET /v1/key, sent as a bearer token", async (t) => {
  const seen = fakeApi(t, () => [200, { name: "test", balance_usd: 1.5 }]);
  await sandboxplease.check("sp-test-key");
  assert.equal(seen.at(-1)?.path, "/v1/key");
  assert.equal(seen.at(-1)?.auth, "Bearer sp-test-key");
});
