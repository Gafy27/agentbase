// docs/device-sandboxes.md, step 3: the daemon polls the service, runs each command with sh, and posts the output back.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { Config } from "../config.ts";
import { createServer } from "../api/server.ts";
import { DeviceHub } from "../api/device.ts";
import { tempDb } from "../test-db.ts";
import { serveDevice } from "./daemon.ts";

test("the daemon runs a queued command with sh and posts its exit code and output back", async (t) => {
  const db = tempDb();
  const config = Config.parse({ dataDir: db.dir, token: randomBytes(32).toString("base64url"), sealKey: randomBytes(32).toString("base64"), timeouts: { devicePollSeconds: 1 } });
  const hub = new DeviceHub();
  const server = createServer(db, { config, secret: Buffer.alloc(32, 1), hub }).listen(0);
  t.after(() => {
    server.close();
    db.close();
  });
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const made = await fetch(`${base}/machines`, {
    method: "POST", headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
    body: JSON.stringify({ name: "fitlet", provider: "device" }),
  });
  const { id, token } = await made.json() as { id: string; token: string };

  const stop = new AbortController();
  const daemon = serveDevice(base, token, stop.signal);
  t.after(() => stop.abort());
  const out = await hub.run(id, "printf hello; exit 3", 10_000);
  assert.deepEqual(out, { exit: 3, stdout: "hello" });

  stop.abort();
  await daemon;
});
