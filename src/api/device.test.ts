// P16.1: a device through the API, a real daemon over HTTP and the device driver. The daemon runs real shell, in a temporary HOME.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { Config } from "../sandbox/adapter.ts";
import { deviceDriver } from "../sandbox/device.ts";
import { serveDevice } from "../cli/daemon.ts";
import { newSecret } from "../storage/entities.ts";
import { createOrg, hashSecret, migrate } from "../storage/store.ts";
import { DeviceOfflineError } from "../worker/ports.ts";
import { createServer } from "./server.ts";

async function setup() {
  const db = new PGlite();
  await migrate(db);
  const acme = await createOrg(db, "acme");
  const home = mkdtempSync(join(tmpdir(), "agentbase-device-"));
  const realHome = process.env.HOME;
  process.env.HOME = home; // the daemon's commands and their children inherit this
  const server = createServer(db, { pollMs: 5, deviceHoldMs: 50, secret: randomBytes(32), probe: async () => {} }).listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const { id: userId } = (await db.query<{ id: string }>("INSERT INTO users (email, password_hash) VALUES ('owner@acme.test', 'x') RETURNING id")).rows[0]!;
  await db.query("INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'owner')", [acme.id, userId]);
  const cli = newSecret();
  await db.query("INSERT INTO tokens (user_id, org_id, kind, token_hash, expires_at) VALUES ($1, $2, 'cli', $3, now() + interval '1 day')", [userId, acme.id, hashSecret(cli)]);
  const owner = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${cli}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => undefined) as any };
  };
  const close = async () => {
    server.close();
    await db.close();
    process.env.HOME = realHome;
    rmSync(home, { recursive: true, force: true });
  };
  return { db, base, home, owner, close };
}

/** A device's id, as the driver is built from it: the connection's sealed key holds it (P16.1 D2). */
const deviceIdOf = async (db: PGlite, name: string) => (await db.query<{ id: string }>("SELECT id FROM devices WHERE name = $1", [name])).rows[0]!.id;
const driverFor = (db: PGlite, id: string, seconds = "5") =>
  deviceDriver(db, Config.parse({ AGENTBASE_DEVICE_TIMEOUT_SECONDS: seconds, AGENTBASE_DEVICE_POLL_MS: "5" }), id);
/** Whether a process is alive. A process that has exited but not been reaped is a zombie, which is not alive. */
const alive = (pid: string) => {
  try { return !readFileSync(`/proc/${pid}/stat`, "utf8").includes(") Z "); } catch { return false; }
};

test("a device's token is returned once and only its hash is stored; a second device of the same name is refused (P16.1 D2)", async () => {
  const t = await setup();
  const added = await t.owner("POST", "/providers", { provider: "device", name: "laptop" });
  assert.equal(added.status, 201);
  assert.match(added.body.token, /^ab_/);
  assert.equal(added.body.provider, "device");
  const [row] = (await t.db.query("SELECT token_hash FROM devices")).rows as { token_hash: string }[];
  assert.equal(row!.token_hash, hashSecret(added.body.token));
  const listed = await t.owner("GET", "/providers");
  assert.equal(JSON.stringify(listed.body).includes(added.body.token), false, "the list never shows the token");
  assert.equal((await t.owner("POST", "/providers", { provider: "device", name: "laptop" })).status, 409);
  await t.close();
});

test("the device routes take the device's own token only, and a key is refused for a device (P16.1 D3, L2)", async () => {
  const t = await setup();
  const { token } = (await t.owner("POST", "/providers", { provider: "device", name: "laptop" })).body;
  const poll = (bearer: string) => fetch(`${t.base}/device/poll`, { method: "POST", headers: { authorization: `Bearer ${bearer}` } });
  assert.equal((await poll("ab_not-a-device")).status, 401);
  assert.equal((await poll(hashSecret(token))).status, 401, "the stored hash is not a token");
  assert.equal((await poll(token)).status, 204, "the device's own token polls, and an idle poll ends with no command");
  assert.equal((await t.owner("POST", "/providers", { provider: "device", name: "x", key: "k" })).status, 400);
  await t.close();
});

test("the driver runs real shell on the device, in the machine's own folder and HOME, through a real daemon (P16.1 D3, D4)", async () => {
  const t = await setup();
  const { token } = (await t.owner("POST", "/providers", { provider: "device", name: "laptop" })).body;
  const daemon = new AbortController();
  const serving = serveDevice(t.base, token, daemon.signal);
  const id = await deviceIdOf(t.db, "laptop");
  const driver = driverFor(t.db, id);

  await driver.create({ cpu: null, memory_gib: null, image: null }, id);
  const folder = join(t.home, ".agentbase", "machines", id);
  assert.equal(existsSync(folder), true);
  assert.equal(await driver.exec(id, 'printf %s "$HOME"'), folder, "HOME is the machine's folder");
  assert.deepEqual(await driver.list(), [{ id, tags: { agentbase_machine: id } }]);
  await assert.rejects(driver.exec(id, "exit 3"), /exited 3/);

  const pid = (await driver.exec(id, "setsid sleep 30 >/dev/null 2>&1 & echo $!")).trim();
  assert.equal(alive(pid), true);
  await driver.destroy(id);
  assert.equal(existsSync(folder), false, "the folder is removed");
  assert.equal(alive(pid), false, "the machine's processes are killed");

  daemon.abort();
  await serving;
  await t.close();
});

test("removing the device connection deletes the device and its commands (P16.1 D2, D4)", async () => {
  const t = await setup();
  await t.owner("POST", "/providers", { provider: "device", name: "laptop" });
  const id = await deviceIdOf(t.db, "laptop");
  await t.db.query("INSERT INTO device_commands (device_id, command) VALUES ($1, 'true')", [id]);
  assert.equal((await t.owner("DELETE", "/providers/device?name=laptop")).status, 204);
  assert.equal((await t.db.query<{ n: number }>("SELECT count(*)::int AS n FROM devices")).rows[0]!.n, 0);
  assert.equal((await t.db.query<{ n: number }>("SELECT count(*)::int AS n FROM device_commands")).rows[0]!.n, 0);
  await t.close();
});

test("a device whose daemon does not answer is offline, and the error names it (P16.1 D4, D5)", async () => {
  const t = await setup();
  const { token } = (await t.owner("POST", "/providers", { provider: "device", name: "laptop" })).body;
  const daemon = new AbortController();
  const serving = serveDevice(t.base, token, daemon.signal);
  daemon.abort();
  await serving;
  const id = await deviceIdOf(t.db, "laptop");
  await assert.rejects(driverFor(t.db, id, "1").exec(id, "true"), (err: unknown) => err instanceof DeviceOfflineError && err.message === "device laptop is offline");
  assert.equal((await t.db.query<{ n: number }>("SELECT count(*)::int AS n FROM device_commands")).rows[0]!.n, 0, "the unanswered command is dropped");
  await t.close();
});
