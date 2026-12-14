import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { claudeCode } from "./claude-code/index.ts";
import { ProxyOptions, startProxy, type ProxyDeps } from "./proxy.ts";

const PROVIDER = claudeCode.proxy;
const UPSTREAM = PROVIDER.upstream;

const MARKER = `sk-ant-oat01-${randomUUID()}`;
const SUBSCRIPTION = { kind: "subscription" as const, secret: MARKER };

interface Seen { url: string; headers: http.IncomingHttpHeaders; body: string }
type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

/** A stand-in upstream on loopback: records every request it receives. */
async function upstream(handle: Handler) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", (c: string) => { body += c; }).on("end", () => {
      seen.push({ url: req.url ?? "", headers: req.headers, body });
      handle(req, res);
    });
  });
  const base = await new Promise<string>((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
  return { seen, base, server };
}

/** Closes a server and the sockets it holds, the proxy's pooled ones included, so the test process can exit. */
const stopServer = (server: http.Server) => { server.close(); server.closeAllConnections(); };

const reply = (status: number, body = "", headers: http.OutgoingHttpHeaders = {}): Handler => (_req, res) => {
  res.writeHead(status, headers);
  res.end(body);
};

/** Sends the proxy's fetch to the stand-in upstream instead of the fixed one. */
const toFake = (base: string): typeof fetch =>
  ((url: string | URL | Request, init?: RequestInit) => fetch(String(url).replace(UPSTREAM, base), init)) as typeof fetch;

/** Starts a run's proxy on its own socket and returns what the test needs to call it and check it. */
async function startRun(options: Omit<ProxyOptions, "socketPath">, deps: ProxyDeps = {}) {
  const dir = mkdtempSync(join(tmpdir(), "agentbase-run-"));
  const socketPath = join(dir, "model.sock");
  const logs: string[] = [];
  const server = await startProxy({ socketPath, ...options }, PROVIDER, { log: (line: string) => logs.push(line), ...deps });
  const close = () => { server.close(); server.closeAllConnections(); rmSync(dir, { recursive: true, force: true }); };
  return { socketPath, logs, server, close };
}

/** One request on a run's socket, the way the sandbox's claude reaches it. */
function call(socketPath: string, path: string, headers: http.OutgoingHttpHeaders = {}, body = "") {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }>((resolve, reject) => {
    const req = http.request({ socketPath, path, method: "POST", headers }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => { text += c; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

test("the label is dropped and the subscription token goes in authorization only (X1, X2, D2)", async (t) => {
  const up = await upstream(reply(200, "ok"));
  const run = await startRun({ credential: SUBSCRIPTION, requestsPerMinute: 10, allowedPaths: ["/v1/messages"] }, { fetch: toFake(up.base) });
  t.after(() => { run.close(); stopServer(up.server); });

  const res = await call(run.socketPath, "/v1/messages?beta=true", {
    authorization: "Bearer sandbox-label", "x-api-key": "agentbase", "anthropic-version": "2023-06-01",
    "proxy-authorization": "label", "anthropic-beta": "oauth-2025-04-20",
  }, "{}");

  assert.equal(res.status, 200);
  assert.equal(res.text, "ok");
  const got = up.seen[0]!;
  assert.equal(got.url, "/v1/messages?beta=true", "the query is forwarded; only the path is matched");
  assert.equal(got.headers.authorization, `Bearer ${MARKER}`);
  assert.equal(got.headers["x-api-key"], undefined);
  assert.equal(got.headers["proxy-authorization"], undefined);
  assert.equal(got.headers["anthropic-version"], "2023-06-01");
  assert.equal(got.headers["anthropic-beta"], "oauth-2025-04-20");
});

test("an API key goes in x-api-key, and authorization stays empty (X2)", async (t) => {
  const up = await upstream(reply(200, "ok"));
  const run = await startRun({ credential: { kind: "api-key", secret: MARKER }, requestsPerMinute: 10, allowedPaths: ["/v1/messages"] }, { fetch: toFake(up.base) });
  t.after(() => { run.close(); stopServer(up.server); });

  await call(run.socketPath, "/v1/messages", { authorization: "Bearer sandbox-label", "x-api-key": "agentbase" }, "{}");
  assert.equal(up.seen[0]!.headers["x-api-key"], MARKER);
  assert.equal(up.seen[0]!.headers.authorization, undefined);
});

test("paths outside the allowlist, and targets that name another host, are 404 and never reach the upstream (D1a, X3)", async (t) => {
  const up = await upstream(reply(200, "ok"));
  const run = await startRun({ credential: SUBSCRIPTION, requestsPerMinute: 10, allowedPaths: ["/v1/messages"] }, { fetch: toFake(up.base) });
  t.after(() => { run.close(); stopServer(up.server); });

  assert.equal((await call(run.socketPath, "/v1/models")).status, 404);
  assert.equal((await call(run.socketPath, "http://evil.test/v1/messages")).status, 404);
  assert.equal((await call(run.socketPath, "//evil.test/v1/messages")).status, 404);
  assert.equal(up.seen.length, 0);
});

test("record mode allows every path and logs it (D1a, D4)", async (t) => {
  const up = await upstream(reply(200, "ok"));
  const run = await startRun({ credential: SUBSCRIPTION, requestsPerMinute: 10, record: true }, { fetch: toFake(up.base) });
  t.after(() => { run.close(); stopServer(up.server); });

  assert.equal((await call(run.socketPath, "/v1/whatever", {}, "{}")).status, 200);
  assert.deepEqual(JSON.parse(run.logs[0]!), { status: 200, path: "/v1/whatever", bytes_in: 2, bytes_out: 2 });
});

test("the limit refuses with 429 and a retry hint, before the path is checked (D3)", async (t) => {
  const up = await upstream(reply(200, "ok"));
  const run = await startRun({ credential: SUBSCRIPTION, requestsPerMinute: 1, allowedPaths: ["/v1/messages"] }, { fetch: toFake(up.base) });
  t.after(() => { run.close(); stopServer(up.server); });

  assert.equal((await call(run.socketPath, "/v1/messages", {}, "{}")).status, 200);
  const refused = await call(run.socketPath, "/not-allowed");
  assert.equal(refused.status, 429);
  assert.ok(Number(refused.headers["retry-after"]) >= 1);
  assert.equal(up.seen.length, 1);
});

test("a redirect becomes 502 and is not followed (D2)", async (t) => {
  const up = await upstream(reply(302, "", { location: "https://elsewhere.test/" }));
  const run = await startRun({ credential: SUBSCRIPTION, requestsPerMinute: 10, allowedPaths: ["/v1/messages"] }, { fetch: toFake(up.base) });
  t.after(() => { run.close(); stopServer(up.server); });

  assert.equal((await call(run.socketPath, "/v1/messages", {}, "{}")).status, 502);
  assert.equal(up.seen.length, 1);
});

test("an unreachable upstream is a provider-shaped 502 (D2)", async (t) => {
  const run = await startRun({ credential: SUBSCRIPTION, requestsPerMinute: 10, allowedPaths: ["/v1/messages"] }, { fetch: async () => { throw new Error("down"); } });
  t.after(run.close);

  const res = await call(run.socketPath, "/v1/messages", {}, "{}");
  assert.equal(res.status, 502);
  assert.equal((JSON.parse(res.text) as { error: { type: string } }).error.type, "api_error");
});

test("a stream in flight is cut when the run ends, and the socket takes no more calls (T2)", async (t) => {
  const up = await upstream((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("event: ping\n\n"); // the answer never finishes
  });
  const run = await startRun({ credential: SUBSCRIPTION, requestsPerMinute: 10, allowedPaths: ["/v1/messages"] }, { fetch: toFake(up.base) });
  t.after(() => { run.close(); stopServer(up.server); });

  const received = await new Promise<string>((resolve, reject) => {
    const req = http.request({ socketPath: run.socketPath, path: "/v1/messages", method: "POST" }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => {
        text += c;
        run.close(); // the run exits mid-stream
      });
      res.on("error", () => {});
      res.on("close", () => resolve(text));
    });
    req.on("error", () => {});
    req.end("{}");
  });
  assert.equal(received, "event: ping\n\n");
  await assert.rejects(call(run.socketPath, "/v1/messages", {}, "{}"));
});

test("the marker reaches only the upstream: no log, no error body and no response carries it (T1, T3)", async (t) => {
  const up = await upstream((req, res) => {
    if (req.url?.startsWith("/v1/messages/count_tokens")) return reply(302, "", { location: "https://elsewhere.test/" })(req, res);
    return reply(401, '{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}')(req, res);
  });
  const run = await startRun({ credential: SUBSCRIPTION, requestsPerMinute: 3, allowedPaths: ["/v1/messages", "/v1/messages/count_tokens"] }, { fetch: toFake(up.base) });
  t.after(() => { run.close(); stopServer(up.server); });

  const bodies = [
    (await call(run.socketPath, "/not-allowed")).text,                         // bad path
    (await call(run.socketPath, "/v1/messages", {}, "{}")).text,              // upstream 401
    (await call(run.socketPath, "/v1/messages/count_tokens", {}, "{}")).text, // redirect
    (await call(run.socketPath, "/v1/messages", {}, "{}")).text,              // over the limit
  ];
  const everything = [...bodies, ...run.logs].join("\n");
  assert.ok(!everything.includes(MARKER));
  assert.ok(up.seen.every((s) => s.headers.authorization === `Bearer ${MARKER}`), "the upstream is the one place it arrives");
});

test("the options are checked by zod: an unknown credential kind is refused", async () => {
  await assert.rejects(startProxy({ socketPath: "/nonexistent/x.sock", credential: { kind: "e2b", secret: MARKER }, requestsPerMinute: 1 } as unknown as ProxyOptions, PROVIDER));
});
