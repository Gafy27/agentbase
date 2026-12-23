// P6.2 logs. One JSON line per request, one error line per server error under the request id the client got, and nothing a
// secret or an email shape. The provider is a fake whose run call fails with a message full of secret shapes, as a provider error can.
import { SELF, env, fetchMock, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userObject } from "../src/access";
import { loadSettings, vaultKeyring } from "../src/settings";
import { sealColumn } from "../src/vault";

const failing = vi.hoisted(() => ({ message: "" }));

vi.mock("../src/e2b", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/e2b")>()),
  e2b: {
    timeout: { min: 1, max: 1440 },
    sizes: { fixed: true },
    async create() {
      if (failing.message) throw new Error(failing.message);
      return "sbx_log";
    },
    async pause() {},
    async resume() {},
    async destroy() {},
    async list() {
      return [];
    },
    async run() {
      return "";
    },
    isGone: () => false,
  },
}));

const ORIGIN = "http://localhost:8787";
const WORKOS = "https://api.workos.com";
const VERIFIER = "v".repeat(43);
const E2B_KEY = "e2b_NOTAREALKEY_0123456789abcdef0123456789";

// One value of each shape in src/credentials/secret-scan.ts. None is a real credential. Built from fragments, so GitHub's push
// protection does not read the fixtures as keys.
const SECRETS = [
  ["sk-ant-api03-", "abcdefghijklmnop", "qrstuvwxyz"].join(""),
  ["sk-", "proj-", "abcdefghijklmnopqrst", "uvwxyz0123456789ABCD"].join(""),
  ["AKIA", "ABCDEFGHIJ", "KLMNOP"].join(""),
  ["xoxb-", "1234567890-", "abcdefghijkl"].join(""),
  `AIza${"x".repeat(35)}`,
  "-----BEGIN RSA PRIVATE KEY-----",
  `Bearer ${"a".repeat(30)}`,
];

let lines: string[] = [];

beforeEach(() => {
  lines = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => lines.push(line));
  vi.spyOn(console, "error").mockImplementation((line: string) => lines.push(line));
  fetchMock.activate();
  fetchMock.disableNetConnect();
});
afterEach(() => {
  fetchMock.deactivate();
  vi.restoreAllMocks();
});

/** The log lines, parsed. Every line must be JSON: a line that is not is a test failure. */
function logged(): Record<string, unknown>[] {
  return lines.map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function signIn(user: string): Promise<string> {
  fetchMock
    .get(WORKOS)
    .intercept({ path: "/user_management/authenticate", method: "POST" })
    .reply(200, { user: { id: user, email: `${user.toLowerCase()}@example.test` }, access_token: "not-used" });
  const res = await SELF.fetch(`${ORIGIN}/auth/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: "cli-code", code_verifier: VERIFIER, redirect_uri: "http://127.0.0.1:53123/callback" }),
  });
  return ((await res.json()) as { session: string }).session;
}

async function saveKey(user: string): Promise<void> {
  const sealed = sealColumn(vaultKeyring(loadSettings(env)), E2B_KEY);
  await runInDurableObject(userObject(env, user), (_instance, state) => {
    state.storage.sql.exec(
      "INSERT INTO sandbox_connections (user_id, provider, name, sealed, key_id) VALUES (?, 'e2b', 'default', ?, ?)",
      user,
      new Uint8Array(sealed.sealed),
      sealed.key_id,
    );
  });
}

function call(token: string, method: string, path: string, body?: unknown): Promise<Response> {
  return SELF.fetch(`${ORIGIN}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body !== undefined && { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe("logs (P6.2)", () => {
  it("every request writes one info line with its route, status and request id", async () => {
    const res = await SELF.fetch(`${ORIGIN}/health`);
    const requestLines = logged().filter((line) => line.event === "request");
    expect(requestLines).toHaveLength(1);
    expect(requestLines[0]).toMatchObject({
      level: "info",
      route: "/health",
      status: 200,
      request_id: res.headers.get("x-request-id"),
    });
    expect(typeof requestLines[0].ts).toBe("string");
    expect(typeof requestLines[0].ms).toBe("number");
  });

  it("a failing provider call writes one error line, under the request id the client received", async () => {
    const user = `user_01LOG${crypto.randomUUID().replace(/-/g, "")}`;
    const token = await signIn(user);
    await saveKey(user);
    const made = (await (await call(token, "POST", "/machines", { provider: "e2b", name: "logs" })).json()) as { name: string };
    failing.message = "provider said: nothing secret here";

    const res = await call(token, "POST", `/machines/${made.name}/resume`);
    expect(res.status).toBe(502);
    const errors = logged().filter((line) => line.level === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ event: "server_error", route: "POST /machines/:id/resume", status: 502, user_id: user });
    expect(errors[0].request_id).toBe(res.headers.get("x-request-id"));
  });

  it("no secret shape from a provider error reaches the logs", async () => {
    const user = `user_01SEC${crypto.randomUUID().replace(/-/g, "")}`;
    const token = await signIn(user);
    await saveKey(user);
    const made = (await (await call(token, "POST", "/machines", { provider: "e2b", name: "secrets" })).json()) as { name: string };
    failing.message = SECRETS.join(" and ");

    expect((await call(token, "POST", `/machines/${made.name}/resume`)).status).toBe(502);
    const everything = lines.join("\n");
    for (const secret of SECRETS) expect(everything).not.toContain(secret);
    expect(everything).not.toContain(E2B_KEY);
  });

  it("no email is written to the logs", async () => {
    const user = `user_01MAIL${crypto.randomUUID().replace(/-/g, "")}`;
    await signIn(user);
    expect(lines.join("\n")).not.toContain("@example.test");
    expect(lines.join("\n")).not.toContain(user.toLowerCase() + "@");
  });
});
