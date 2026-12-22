// P6.2 rate limits. The bindings are Cloudflare's Rate Limiting binding, run by miniflare with the limits in vitest.config.mts
// (120 a minute per token, 30 a minute per IP on /auth/*). Each test uses its own token or IP, so no test sees another's count.
import { SELF, fetchMock } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { signInUser } from "./owner";

const ORIGIN = "http://localhost:8787";
const VERIFIER = "v".repeat(43);
const API_LIMIT = 120;
const AUTH_LIMIT = 30;
/** The API case sends API_LIMIT + 1 requests at once. The budget covers a loaded run, where each request still has to wake the User object. */
const SEQUENTIAL_REQUESTS_MS = 30_000;

beforeEach(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});
afterEach(() => {
  fetchMock.deactivate();
});

/** Signs `user` in on the CLI path. Each call is one more session of the same user, with its own token. */
async function signIn(user: string): Promise<string> {
  return (await signInUser(user)).session;
}

const listMachines = (token: string) => SELF.fetch(`${ORIGIN}/machines`, { headers: { authorization: `Bearer ${token}` } });

describe("rate limits (P6.2)", () => {
  it("a token past its limit is a 429 with retry-after; another token of the same user is not affected", async () => {
    const user = `user_01RATE${crypto.randomUUID().replace(/-/g, "")}`;
    const limited = await signIn(user);
    const other = await signIn(user);

    // The burst goes out at once. One request after another takes longer under a loaded suite, and the limit's window drains while
    // they run, so the test would never reach the limit.
    const burst = await Promise.all(Array.from({ length: API_LIMIT + 1 }, () => listMachines(limited)));
    const statuses = burst.map((res) => res.status);
    expect(statuses.filter((status) => status !== 200 && status !== 429)).toEqual([]);
    const refused = burst.find((res) => res.status === 429) ?? null;
    expect(refused).not.toBeNull();
    expect(refused!.headers.get("retry-after")).toBe("60");
    const body = (await refused!.json()) as { error: string; request_id: string };
    expect(body).toEqual({ error: "rate limited", request_id: refused!.headers.get("x-request-id") });

    expect((await listMachines(other)).status).toBe(200);
  }, SEQUENTIAL_REQUESTS_MS);

  it("/auth/* is limited per IP: the 31st request from one IP is a 429, and another IP is not affected", async () => {
    const post = (ip: string) =>
      SELF.fetch(`${ORIGIN}/auth/token`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": ip },
        body: "{}",
      });
    const ip = "198.51.100.23";
    for (let i = 0; i < AUTH_LIMIT; i++) expect((await post(ip)).status).toBe(400);

    const refused = await post(ip);
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("60");
    expect((await post("198.51.100.24")).status).toBe(400);
  });
});
