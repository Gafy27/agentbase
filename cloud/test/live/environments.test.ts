// P6.1 live test: staging and production share nothing, so a staging token is refused by production. Runs against the two deployed
// Workers, in Node, after the staging deploy in CI (.github/workflows/cloud-deploy.yml). Skipped unless the variables are set.
//   AGENTBASE_LIVE_URL         staging's origin (shared with the E2B live test)
//   AGENTBASE_LIVE_TOKEN       a staging API token with machines:read
//   AGENTBASE_PRODUCTION_URL   production's origin
//   AGENTBASE_PRODUCTION_TOKEN optional: a production API token with machines:read, for the reverse check
import { describe, expect, it } from "vitest";

const STAGING = process.env.AGENTBASE_LIVE_URL?.replace(/\/+$/, "");
const STAGING_TOKEN = process.env.AGENTBASE_LIVE_TOKEN;
const PRODUCTION = process.env.AGENTBASE_PRODUCTION_URL?.replace(/\/+$/, "");
const PRODUCTION_TOKEN = process.env.AGENTBASE_PRODUCTION_TOKEN;

function machinesAt(origin: string, token: string): Promise<Response> {
  return fetch(`${origin}/machines`, { headers: { authorization: `Bearer ${token}` } });
}

describe.skipIf(!(STAGING && STAGING_TOKEN && PRODUCTION))("environments are separate (P6.1, live)", () => {
  it("a staging token works on staging and returns 401 on production", async () => {
    expect((await machinesAt(STAGING!, STAGING_TOKEN!)).status).toBe(200);
    expect((await machinesAt(PRODUCTION!, STAGING_TOKEN!)).status).toBe(401);
  });

  it.skipIf(!PRODUCTION_TOKEN)("a production token returns 401 on staging", async () => {
    expect((await machinesAt(PRODUCTION!, PRODUCTION_TOKEN!)).status).toBe(200);
    expect((await machinesAt(STAGING!, PRODUCTION_TOKEN!)).status).toBe(401);
  });
});
