import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Config } from "../../config.ts";
import { PUBLIC_URL_ENV, publicUrlScript, Version } from "../core.ts";
import { encodeRust, t3 } from "./index.ts";

const svc = Config.parse({}).ades.t3;
const require = createRequire(import.meta.url);

// The preload reads the published address from the file the launcher names; the tests write it as the pairing flow does, by a rename.
const dataDir = mkdtempSync(join(tmpdir(), "t3-preload-"));
const urlFile = join(dataDir, "public-url");
process.env[PUBLIC_URL_ENV] = urlFile;
function publish(url: string | null) {
  if (url === null) return rmSync(urlFile, { force: true });
  writeFileSync(`${urlFile}.new`, `${url}\n`);
  renameSync(`${urlFile}.new`, urlFile);
}

/** Feeds a request with these headers through the preload, as Node would before T3 reads it, and returns it. */
function deliver(headers: Record<string, string>, peer = "10.0.0.7"): IncomingMessage {
  require("./forwarded-host.cjs"); // a no-op after the first load: it wraps the server's emit once
  const rawHeaders = Object.entries(headers).flat();
  const req = { headers: { ...headers }, rawHeaders, socket: { remoteAddress: peer } } as unknown as IncomingMessage;
  createServer().emit("request", req, {});
  return req;
}

test("the pairing code is the Token line of t3 pair, and nothing else", () => {
  assert.equal(t3.parseCode("Pairing started\nToken: abc-DEF_123\n"), "abc-DEF_123");
  assert.equal(t3.parseCode("Token:\n"), null);
  assert.equal(t3.parseCode("no token here"), null);
});

test("the link is t3code://pair with the pairing URL percent-encoded the way the desktop app does", () => {
  const link = t3.link("https://3774-abc.example.test/", "CODE");
  assert.equal(link, "t3code://pair?pairingUrl=https%3A%2F%2F3774-abc.example.test%2Fpair%23token%3DCODE");
  assert.equal(encodeRust("a b!'()*~"), "a%20b%21%27%28%29%2A~");
});

test("DPoP applies only when the desktop app and the server are both at the DPoP version or later", () => {
  const since = Version.parse("0.1.11-nightly.20261118.4903");
  const dp = t3.dpop!;
  assert.equal(dp(since, since), true);
  assert.equal(dp(Version.parse("0.1.11-nightly.20261117.1"), since), false);
  assert.equal(dp(since, null), false, "a server with no version does not do DPoP");
});

test("the pairing command uses the label and the machine's own data directory", () => {
  const cmd = t3.pairing(svc);
  assert.ok(cmd.includes("--label 'agentbase'"));
  assert.ok(cmd.includes('--base-dir "$base"'));
});

test("the launch command serves on the configured port and workdir", () => {
  const cmd = t3.launch({ ...svc, port: 4444 });
  assert.ok(cmd.includes("--port 4444"));
  assert.ok(cmd.endsWith('"$workdir"'));
});

test("the preload is loaded through NODE_OPTIONS, by the path it is given", () => {
  assert.equal(t3.preload!.option("/home/u/.local/share/t3-agentbase/forwarded-host.cjs"), "--require=/home/u/.local/share/t3-agentbase/forwarded-host.cjs");
});

test("a request through the instabox proxy gets the public host and the https scheme", () => {
  publish("https://3774-abc123.example.test");
  const req = deliver({ host: "127.0.0.1:3774", "x-forwarded-host": "3774-abc123.example.test" });
  assert.equal(req.headers.host, "3774-abc123.example.test");
  assert.equal(req.headers["x-forwarded-proto"], "https");
  assert.deepEqual(req.rawHeaders.slice(0, 2), ["host", "3774-abc123.example.test"], "the raw list agrees with the parsed headers");
});

test("a request to the E2B public address gets the https scheme and keeps its host", () => {
  publish("https://3774-abc123.e2b.app");
  const req = deliver({ host: "3774-abc123.e2b.app" });
  assert.equal(req.headers.host, "3774-abc123.e2b.app");
  assert.equal(req.headers["x-forwarded-proto"], "https");
  assert.ok(req.rawHeaders.includes("x-forwarded-proto"), "the scheme is in the raw list too");
});

test("a request to an Agent37 public port, whose host is a slug of its own, gets the published host and scheme", () => {
  publish("https://q7x2mf9kd0pa4wz8nb3c.agent37.app/");
  const direct = deliver({ host: "q7x2mf9kd0pa4wz8nb3c.agent37.app", "x-forwarded-proto": "http" });
  assert.equal(direct.headers.host, "q7x2mf9kd0pa4wz8nb3c.agent37.app");
  assert.equal(direct.headers["x-forwarded-proto"], "https", "the edge's own http hop is not the URL the client signed");
  const proxied = deliver({ host: "10.1.2.3:3774", forwarded: 'for=1.2.3.4;host="Q7X2MF9KD0PA4WZ8NB3C.agent37.app";proto=https' });
  assert.equal(proxied.headers.host, "q7x2mf9kd0pa4wz8nb3c.agent37.app", "the RFC 7239 Forwarded host counts too");
});

test("a new published address takes effect without a restart, and before any is written nothing changes", () => {
  publish(null);
  assert.equal(deliver({ host: "3774-abc123.e2b.app" }).headers["x-forwarded-proto"], undefined);
  publish("https://new-host.example.test");
  assert.equal(deliver({ host: "new-host.example.test" }).headers["x-forwarded-proto"], "https");
  assert.equal(deliver({ host: "3774-abc123.e2b.app" }).headers["x-forwarded-proto"], undefined, "the old address no longer counts");
});

test("a request for another host is left alone", () => {
  publish("https://3774-abc123.e2b.app");
  const req = deliver({ host: "example.com" });
  assert.equal(req.headers["x-forwarded-proto"], undefined);
  assert.equal(req.headers.host, "example.com");
  const local = deliver({ host: "127.0.0.1:3774" }, "127.0.0.1");
  assert.equal(local.headers.host, "127.0.0.1:3774", "a request from inside the sandbox keeps its own address");
});

test("the published address is written by a rename, quoted, and only when it is an http address", () => {
  const script = publicUrlScript(t3, "https://q7x2mf9kd0pa4wz8nb3c.agent37.app");
  assert.ok(script.includes(`printf '%s\\n' 'https://q7x2mf9kd0pa4wz8nb3c.agent37.app/' > "$dir/public-url".new`));
  assert.ok(script.includes('mv -f "$dir/public-url".new "$dir/public-url"'));
  assert.throws(() => publicUrlScript(t3, "file:///etc/passwd"), /not an http address/);
});

test.after(() => rmSync(dataDir, { recursive: true, force: true }));
