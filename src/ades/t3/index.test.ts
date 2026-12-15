import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Config } from "../../config.ts";
import { PUBLIC_URL_ENV, publicUrlScript, serviceSettings, Version } from "../core.ts";
import { encodeRust, t3 } from "./index.ts";

const svc = serviceSettings(t3, Config.parse({}), {});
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

/** A DPoP proof shaped like the desktop app's: only its htu claim matters to the preload, which does not verify it (T3 does). */
function proof(htu: string): string {
  const part = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${part({ typ: "dpop+jwt", alg: "ES256" })}.${part({ htm: "POST", htu, iat: 1, jti: "j" })}.c2ln`;
}

test("a host with the scheme's own port, or named in X-Original-Host, is the published host", () => {
  publish("https://q7x2mf9kd0pa4wz8nb3c.agent37.app");
  assert.equal(deliver({ host: "q7x2mf9kd0pa4wz8nb3c.agent37.app:443" }).headers.host, "q7x2mf9kd0pa4wz8nb3c.agent37.app");
  assert.equal(deliver({ host: "q7x2mf9kd0pa4wz8nb3c.agent37.app." }).headers["x-forwarded-proto"], "https", "a trailing dot is the same host");
  const original = deliver({ host: "10.1.2.3:3774", "x-forwarded-host": "edge-7.internal", "x-original-host": "q7x2mf9kd0pa4wz8nb3c.agent37.app" });
  assert.equal(original.headers.host, "q7x2mf9kd0pa4wz8nb3c.agent37.app", "a match in any header counts, whatever the others say");
  assert.equal(deliver({ host: "q7x2mf9kd0pa4wz8nb3c.agent37.app:8443" }).headers["x-forwarded-proto"], undefined, "another port is another address");
});

test("a request that keeps none of the public host, through a hop inside the sandbox, is matched by the address its DPoP proof was signed for", () => {
  publish("https://q7x2mf9kd0pa4wz8nb3c.agent37.app");
  const token = deliver({ host: "localhost:3774", "x-forwarded-proto": "http", dpop: proof("https://q7x2mf9kd0pa4wz8nb3c.agent37.app/oauth/token") }, "127.0.0.1");
  assert.equal(token.headers.host, "q7x2mf9kd0pa4wz8nb3c.agent37.app");
  assert.equal(token.headers["x-forwarded-proto"], "https");
  const upgrade = deliver({ host: "localhost:3774" }, "127.0.0.1");
  assert.equal(upgrade.headers.host, "localhost:3774", "no proof and no host: left alone");
  const ws = { headers: { host: "localhost:3774" }, rawHeaders: ["host", "localhost:3774"], url: `/ws?wsTicket=t&dpop=${proof("wss://q7x2mf9kd0pa4wz8nb3c.agent37.app/ws")}`, socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage;
  createServer().emit("upgrade", ws, {}, Buffer.alloc(0));
  assert.equal(ws.headers.host, "q7x2mf9kd0pa4wz8nb3c.agent37.app", "a WebSocket upgrade carries its proof in the query");
  const other = deliver({ host: "localhost:3774", dpop: proof("https://someone-else.example.test/oauth/token") }, "127.0.0.1");
  assert.equal(other.headers.host, "localhost:3774", "a proof for another address changes nothing");
  assert.equal(deliver({ host: "localhost:3774", dpop: "not-a-jwt" }, "127.0.0.1").headers.host, "localhost:3774");
});

test("a signed request that names another host is logged once with the headers that name it", (t) => {
  publish("https://q7x2mf9kd0pa4wz8nb3c.agent37.app");
  const lines: string[] = [];
  t.mock.method(console, "error", (line: string) => lines.push(line));
  const headers = { host: "localhost:3774", "x-forwarded-host": "edge-9.internal", dpop: proof("https://other.example.test/oauth/token") };
  deliver(headers, "127.0.0.1");
  deliver(headers, "127.0.0.1");
  deliver({ host: "localhost:3774" }, "127.0.0.1");
  assert.deepEqual(lines, [
    'agentbase: a request from 127.0.0.1 with host="localhost:3774" x-forwarded-host="edge-9.internal", and a DPoP proof signed for other.example.test does not name the published q7x2mf9kd0pa4wz8nb3c.agent37.app; it is left as it is',
  ]);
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
