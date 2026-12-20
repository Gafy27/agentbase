// P6.1: a Worker with a missing or bad setting answers every protected route with a named 500, and never with a pass.
// The cross-environment rule (a staging token is 401 on production) needs two deployed Workers: test/live/environments.test.ts.
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import type { Environment } from "../src/settings";

const ORIGIN = "http://localhost:8787";

function as(environment: Environment | undefined, path: string): Promise<Response> {
  return worker.fetch(new Request(`${ORIGIN}${path}`), { ...env, ENVIRONMENT: environment });
}

describe("environments (P6.1)", () => {
  it("a missing ENVIRONMENT is a named 500 on a protected route, never a pass", async () => {
    const res = await as(undefined, "/machines");
    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: string }).error).toContain("ENVIRONMENT");
  });
});
