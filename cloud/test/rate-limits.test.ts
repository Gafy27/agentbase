// P6.2 rate limits. The bindings are Cloudflare's Rate Limiting binding, run by miniflare with the limits in vitest.config.mts
// (120 a minute per token, 30 a minute per IP on /auth/*). Each test uses its own token or IP, so no test sees another's count.
import { SELF, fetchMock } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const ORIGIN = "http://localhost:8787";
const WORKOS = "https://api.workos.com";
const VERIFIER = "v".repeat(43);
const API_LIMIT = 120;
const AUTH_LIMIT = 30;
/**
 * The API case sends requests one after another until one is refused. The limit's windows are fixed to the clock (miniflare counts per
 * floor(now / period)), so a run that crosses a minute boundary restarts the count there: the refusal then comes within two windows' worth.
 * That is why the run may take up to 2 * API_LIMIT + 1 requests, and why it needs more than the runner's default 5 seconds when the suite runs in parallel.
 */
const MAX_SEQUENTIAL_REQUESTS = 2 * API_LIMIT + 1;
const SEQUENTIAL_REQUESTS_MS = 60_000;

beforeEach(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});
afterEach(() => {
  fetchMock.deactivate();
});

/** Signs `user` in on the CLI path. Each call is one more session of the same user, with its own token. */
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

const listMachines = (token: string) => SELF.fetch(`${ORIGIN}/machines`, { headers: { authorization: `Bearer ${token}` } });

describe("rate limits (P6.2)", () => {
  it("a token past its limit is a 429 with retry-after; another token of the same user is not affected", async () => {
    const user = `user_01RATE${crypto.randomUUID().replace(/-/g, "")}`;
    const limited = await signIn(user);
    const other = await signIn(user);

    let refused: Response | null = null;
    for (let i = 0; i < MAX_SEQUENTIAL_REQUESTS && refused === null; i++) {
      const res = await listMachines(limited);
      if (res.status === 429) refused = res;
      else expect(res.status).toBe(200);
    }
    expect(refused).not.toBeNull();
    expect(refused!.headers.get("retry-after")).toBe("60");
    const body = (await refused!.json()) as { error: string; request_id: string };
    expect(body).toEqual({ error: "rate limited", request_id: refused!.headers.get("x-request-id") });

    expect((await listMachines(other)).status).toBe(200);
  }, SEQUENTIAL_REQUESTS_MS);

  it("/auth/* is limited per IP: a request past the limit from one IP is a 429, and another IP is not affected", async () => {
    const post = (ip: string) =>
      SELF.fetch(`${ORIGIN}/auth/token`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": ip },
        body: "{}",
      });
    const ip = "198.51.100.23";
    // Each request before the refusal is a 400 (the body is empty). The windows are fixed to the clock, so the refusal may come up to two
    // windows' worth of requests in (see MAX_SEQUENTIAL_REQUESTS).
    let refused: Response | null = null;
    for (let i = 0; i < 2 * AUTH_LIMIT + 1 && refused === null; i++) {
      const res = await post(ip);
      if (res.status === 429) refused = res;
      else expect(res.status).toBe(400);
    }
    expect(refused).not.toBeNull();
    expect(refused!.headers.get("retry-after")).toBe("60");
    expect((await post("198.51.100.24")).status).toBe(400);
  });
});
