import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { ApiError, createApi, type Method } from "./client.ts";
import { ApiReply } from "../schemas.ts";

const TOKEN = "test-token";

/** A fake API: it checks the bearer token, and answers the routes the tests name. */
function fakeServer(handler: (method: string, url: string, body: unknown, res: ServerResponse) => void): Promise<{ server: Server; url: string }> {
  return new Promise((resolve) => {
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.headers.authorization !== `Bearer ${TOKEN}`) {
        res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      let raw = "";
      req.on("data", (c: Buffer) => (raw += c));
      req.on("end", () => handler(req.method ?? "", req.url ?? "", raw ? JSON.parse(raw) : undefined, res));
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }));
  });
}

/** The transport the app uses in Tauri, here over fetch: it adds the token the shell would add. */
const fetchTransport = (base: string) => async (method: Method, path: string, body?: unknown) => {
  const res = await fetch(base + path, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return ApiReply.parse({ status: res.status, body: text ? JSON.parse(text) : null });
};

test("a machines reply is parsed into the contract's machines", async () => {
  const { server, url } = await fakeServer((_m, _u, _b, res) => {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([{ name: "dev", provider: "e2b", cpu: null, memory_gib: null, state: "paused", kind: "sandbox", paired_ades: [], id: "x", timeout_minutes: 30 }]));
  });
  try {
    const api = createApi(fetchTransport(url));
    const rows = await api.call("GET /machines");
    assert.equal(rows[0]?.name, "dev");
    assert.equal(rows[0]?.state, "paused");
  } finally {
    server.close();
  }
});

test("a 204 reply is null", async () => {
  const { server, url } = await fakeServer((_m, _u, _b, res) => res.writeHead(204).end());
  try {
    const api = createApi(fetchTransport(url));
    assert.equal(await api.call("DELETE /machines/:id", { params: { id: "dev" } }), null);
  } finally {
    server.close();
  }
});

test("a refused request throws an ApiError with the server's message and issues", async () => {
  const { server, url } = await fakeServer((_m, _u, _b, res) => {
    res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "bad request", issues: [{ path: ["provider"], message: "not a provider" }] }));
  });
  try {
    const api = createApi(fetchTransport(url));
    await assert.rejects(api.call("POST /machines", { body: { name: "x", provider: "e2b" } }), (err: unknown) => {
      assert.ok(err instanceof ApiError);
      assert.equal(err.status, 400);
      assert.equal(err.message, "bad request\n  provider: not a provider");
      return true;
    });
  } finally {
    server.close();
  }
});

test("a 401 names the token, without the token", async () => {
  const { server, url } = await fakeServer(() => undefined);
  try {
    const api = createApi(async (method, path) => {
      const res = await fetch(url + path, { method, headers: { authorization: "Bearer wrong" } });
      return ApiReply.parse({ status: res.status, body: await res.json() });
    });
    await assert.rejects(api.call("GET /machines"), /not authorized: the server holds a different token/);
  } finally {
    server.close();
  }
});

test("a reply the contract does not expect is a parse error, not a value", async () => {
  const { server, url } = await fakeServer((_m, _u, _b, res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ name: 7 })));
  try {
    const api = createApi(fetchTransport(url));
    await assert.rejects(api.call("GET /machines/:id", { params: { id: "dev" } }));
  } finally {
    server.close();
  }
});

test("a path parameter is encoded, so a name cannot add a path segment", async () => {
  const seen: string[] = [];
  const api = createApi(async (method, path) => {
    seen.push(`${method} ${path}`);
    return { status: 204, body: null };
  });
  await api.call("DELETE /machines/:id", { params: { id: "a/b c" } });
  assert.deepEqual(seen, ["DELETE /machines/a%2Fb%20c"]);
});

test("a query is sent as the contract's query", async () => {
  const seen: string[] = [];
  const api = createApi(async (method, path) => {
    seen.push(`${method} ${path}`);
    return { status: 204, body: null };
  });
  await api.call("DELETE /providers/:id", { params: { id: "e2b" }, query: { name: "work" } });
  assert.deepEqual(seen, ["DELETE /providers/e2b?name=work"]);
});

test("a body the contract refuses is not sent", async () => {
  let sent = false;
  const api = createApi(async () => {
    sent = true;
    return { status: 201, body: null };
  });
  await assert.rejects(api.call("POST /machines", { body: { name: "x", provider: "e2b", bogus: true } as never }));
  assert.equal(sent, false);
});
