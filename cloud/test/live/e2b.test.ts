// P2.4 live test: one machine on real E2B, through the public API of a deployed Worker (staging). It saves the key, creates a machine,
// runs echo ok, pauses, resumes, runs echo ok again, deletes, and asks E2B that the sandbox is gone. Its sandbox is destroyed in a
// finally, whatever happened. Skipped unless all three variables are set, so `npm test` never touches a provider.
//   AGENTBASE_LIVE_URL    the Worker's origin, for example https://staging.example.com
//   AGENTBASE_LIVE_TOKEN  an API token with machines:read, machines:write and providers:write
//   E2B_API_KEY           a throwaway E2B key; the test saves it under a random name and removes it at the end
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const BASE = process.env.AGENTBASE_LIVE_URL?.replace(/\/+$/, "");
const TOKEN = process.env.AGENTBASE_LIVE_TOKEN;
const E2B_KEY = process.env.E2B_API_KEY;
const E2B_API = "https://api.e2b.app";
const TAG = "agentbase_machine";
const live = Boolean(BASE && TOKEN && E2B_KEY);

const name = `live-${Date.now().toString(36)}`;
const keyName = name;

let machineId: string | undefined;

async function api(method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, ...(body !== undefined && { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

/** E2B's own list of sandboxes, read with the key directly. Running and paused sandboxes are listed by default. */
async function e2bSandboxes(): Promise<{ sandboxID: string; metadata?: Record<string, string> }[]> {
  const res = await fetch(`${E2B_API}/v2/sandboxes?limit=100`, { headers: { "X-API-KEY": E2B_KEY! } });
  if (!res.ok) throw new Error(`E2B list failed with ${res.status}`);
  return (await res.json()) as { sandboxID: string; metadata?: Record<string, string> }[];
}

/** The sandboxes that belong to this run's machine. */
async function ourSandboxes() {
  return (await e2bSandboxes()).filter((sandbox) => sandbox.metadata?.[TAG] === machineId);
}

describe.skipIf(!live)("E2B machine, live", () => {
  beforeAll(async () => {
    const saved = await api("POST", "/providers", { provider: "e2b", name: keyName, key: E2B_KEY });
    expect(saved.status).toBe(201);
  });

  afterAll(async () => {
    // Destroy whatever this run left at E2B, then remove the machine and the key it used.
    if (machineId) {
      for (const sandbox of await ourSandboxes().catch(() => [])) {
        await fetch(`${E2B_API}/sandboxes/${sandbox.sandboxID}`, { method: "DELETE", headers: { "X-API-KEY": E2B_KEY! } });
      }
      await api("DELETE", `/machines/${machineId}`).catch(() => undefined);
    }
    await api("DELETE", `/providers/e2b?name=${keyName}`).catch(() => undefined);
  });

  it("creates, checks, pauses, resumes and deletes a machine, and E2B has no sandbox left", async () => {
    const created = await api("POST", "/machines", { name, provider: "e2b", connection: keyName });
    expect(created.status).toBe(201);
    expect(created.json.state).toBeNull();
    machineId = created.json.id;

    const first = await api("POST", `/machines/${machineId}/check`);
    expect(first.json).toMatchObject({ state: "running", ok: true });
    expect(await ourSandboxes()).toHaveLength(1);

    const paused = await api("POST", `/machines/${machineId}/pause`);
    expect(paused.json.state).toBe("paused");

    const resumed = await api("POST", `/machines/${machineId}/resume`);
    expect(resumed.json.state).toBe("running");

    const second = await api("POST", `/machines/${machineId}/check`);
    expect(second.json).toMatchObject({ state: "running", ok: true });

    const deleted = await api("DELETE", `/machines/${machineId}`);
    expect(deleted.status).toBe(200);
    expect(await ourSandboxes()).toHaveLength(0);
    machineId = undefined;
  }, 300_000);
});
