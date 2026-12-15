// Client profiles (P21.5): the registry checks each profile's data, the cards and entries match the design, and a profile that is not in the
// registry runs through the same core without any change to it.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { json } from "node:stream/consumers";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { PermissionMode } from "../../agent/approvals.ts";
import { createAdapter } from "../core/adapter.ts";
import { createRpc } from "../core/rpc.ts";
import { httpAgentServer } from "../http.ts";
import { generic } from "./generic.ts";
import { adapterSettings, acpArgs, keepCwd, ProfileData, type ClientProfile } from "./profile.ts";
import { DEFAULT_PROFILE, ProfileId, profiles, profileOf } from "./index.ts";
import { t3Card, t3code, T3_CARD, T3Mode } from "./t3code.ts";
import { zed, zedAgentServers } from "./zed.ts";

test("every registered profile passes the data check, and the ids are unique", () => {
  const ids = profiles.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const p of profiles) assert.doesNotThrow(() => ProfileData.parse(p));
  assert.deepEqual(ProfileId.options, ids);
  assert.equal(DEFAULT_PROFILE, generic.id);
});

test("a profile with a bad id or a permission value that is not a mode is refused by its data check", () => {
  assert.throws(() => ProfileData.parse({ id: "T3 Code", defaults: { permissions: "ask" } }));
  assert.throws(() => ProfileData.parse({ id: "x", defaults: { permissions: "yolo" } }));
});

test("the T3 card has the executable, acp, --machine and the machine; --permissions only when given (design 5.1)", () => {
  assert.deepEqual(t3Card("laptop-dev"), { executable: "agentbase", args: ["acp", "--machine", "laptop-dev"] });
  assert.deepEqual(t3Card("build-box", "edits"), { executable: "agentbase", args: ["acp", "--machine", "build-box", "--permissions", "edits"] });
});

test("every T3 thread mode has a card, and full access is the only one that asks for bypass (design 4.6)", () => {
  assert.deepEqual(T3Mode.options, Object.keys(T3_CARD));
  const bypass = T3Mode.options.filter((m) => T3_CARD[m] === PermissionMode.enum.all);
  assert.deepEqual(bypass, ["full_access"]);
});

test("the Zed entries are custom agents with one key per machine (design 5.2)", () => {
  assert.deepEqual(zedAgentServers([{ machine: "laptop-dev" }, { machine: "build-box", permissions: "edits" }]), {
    agent_servers: {
      "agentbase-laptop-dev": { type: "custom", command: "agentbase", args: ["acp", "--machine", "laptop-dev"] },
      "agentbase-build-box": { type: "custom", command: "agentbase", args: ["acp", "--machine", "build-box", "--permissions", "edits"] },
    },
  });
  assert.throws(() => zedAgentServers([{ machine: "bad name" }]));
});

test("a machine name that is not a slug is refused before it reaches a card or an entry", () => {
  assert.throws(() => acpArgs("laptop dev"));
  assert.throws(() => t3Card("x; rm -rf"));
});

test("the profile's preferred version is answered when the client asks for one the adapter does not implement", () => {
  assert.equal(t3code.preferredVersion, 1);
  assert.equal(adapterSettings(t3code).preferredVersion, 1);
  assert.equal(adapterSettings(generic).preferredVersion, undefined);
  assert.equal(keepCwd("/a/b"), "/a/b");
});

test("--client picks a registered profile, and an unknown id is refused by the flag's enum", () => {
  assert.equal(profileOf("zed"), zed);
  assert.throws(() => ProfileId.parse("cursor"));
});

// --- A fake profile through the unchanged core ---

const git = (dir: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-C", dir, ...args], { encoding: "utf8" });

const FAKE: ClientProfile = {
  id: "fake-editor",
  preferredVersion: 1,
  defaults: { permissions: PermissionMode.enum.edits },
  normalizeCwd: (cwd) => cwd.replace(/\/+$/, ""),
};

/** A server that records the body of each new session and answers with its id and models, as the server does. Nothing else is needed for session/new. */
async function recordingServer(): Promise<{ bodies: unknown[]; url: string; close: () => Promise<void> }> {
  const bodies: unknown[] = [];
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method === "POST" && req.url === "/agent-sessions") {
      bodies.push(await json(req));
      const models = [{ id: "claude-opus-5-5", name: "Claude Opus 5.5" }];
      res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ id: "s-1", model: models[0]!.id, models }));
    } else res.writeHead(404).end();
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const { port } = server.address() as AddressInfo;
  return { bodies, url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((done) => server.close(() => done())) };
}

test("a fake profile runs through the unchanged core: its default permission and its cwd rewrite reach the server", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agentbase-profile-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "README"), "shop\n");
  git(dir, "add", "README");
  git(dir, "commit", "-q", "-m", "init");
  git(dir, "remote", "add", "origin", "https://github.com/acme/shop.git");
  git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");

  const fake = await recordingServer();
  t.after(fake.close);
  const input = new PassThrough();
  const output = new PassThrough();
  const rpc = createRpc({ input, output, log: () => {} });
  const adapter = createAdapter({
    server: httpAgentServer({ url: fake.url, token: "t", machine: "laptop" }),
    reconnect: { firstMs: 1, maxMs: 4, growth: 2, attempts: 3 },
    machine: "laptop",
    version: "0.0.0-test",
    log: () => {},
    notify: rpc.notify,
    request: rpc.request,
    ...adapterSettings(FAKE),
  });
  const listening = rpc.listen(adapter.handlers);
  const lines = createInterface({ input: output })[Symbol.asyncIterator]();
  // The trailing slash is the fake profile's rewrite; the core never sees it.
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: dir + "//", mcpServers: [] } }) + "\n");
  const reply = JSON.parse(String((await lines.next()).value));
  assert.equal(reply.result.sessionId, "s-1");
  assert.equal(fake.bodies.length, 1);
  assert.equal((fake.bodies[0] as { policy: string }).policy, "edits");
  assert.equal((fake.bodies[0] as { machine: string }).machine, "laptop");
  input.end();
  await listening;
});
