// P7.1 live test: one machine on one real sandbox provider, through the public API of a deployed Worker (staging). It saves the key,
// creates a machine, runs echo ok, pauses, resumes, runs echo ok again, opens a terminal and reads its first output, deletes the machine,
// and asks the provider that no sandbox of the machine is left. Any sandbox it made is destroyed in a finally, whatever happened.
// Run it as `npm run test:live -- <provider>`. Skipped unless these are set, so `npm test` never touches a provider.
//   AGENTBASE_LIVE_PROVIDER  the provider's name, as CLOUD_PROVIDERS lists it (scripts/live.mjs sets it from the argument)
//   AGENTBASE_LIVE_URL       the Worker's origin, for example https://staging.example.com
//   AGENTBASE_LIVE_TOKEN     an API token with machines:read, machines:write, sessions:write and providers:write
//   AGENTBASE_LIVE_KEY       a throwaway key for the provider, as POST /providers takes it; the test removes it at the end
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CLOUD_PROVIDERS, type ProviderName } from "../../src/drivers";
import type { SandboxDriver } from "../../src/e2b";

const BASE = process.env.AGENTBASE_LIVE_URL?.replace(/\/+$/, "");
const TOKEN = process.env.AGENTBASE_LIVE_TOKEN;
const KEY = process.env.AGENTBASE_LIVE_KEY;
const PROVIDER = process.env.AGENTBASE_LIVE_PROVIDER ?? "";
const live = Boolean(BASE && TOKEN && KEY && PROVIDER);

const MACHINE_TAG = "agentbase_machine";
const name = `live-${Date.now().toString(36)}`;
const driver: SandboxDriver | undefined = Object.hasOwn(CLOUD_PROVIDERS, PROVIDER) ? CLOUD_PROVIDERS[PROVIDER as ProviderName] : undefined;

/** The part of a websocket this test uses. Node's WebSocket takes headers as its second argument; the Workers types do not declare it. */
interface LiveSocket {
  binaryType: string;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  close(): void;
}
const Socket = globalThis.WebSocket as unknown as new (url: string, init: { headers: Record<string, string> }) => LiveSocket;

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

/** The sandboxes the provider lists for this run's machine, read with the key directly through its own driver. */
async function ownSandboxes() {
  return (await driver!.list(KEY!)).filter((sandbox) => sandbox.metadata[MACHINE_TAG] === machineId);
}

/** Opens a terminal on the machine the way a client does (a session, then the websocket) and reads the first output within a minute. */
async function readTerminal(): Promise<void> {
  const session = await api("POST", `/machines/${machineId}/sessions`, { agent: "claude-code" });
  expect(session.status).toBe(201);
  const url = new URL(`${BASE!.replace(/^http/, "ws")}/agent-session/terminal`);
  url.search = new URLSearchParams({ name, session: session.json.id, cols: "80", rows: "24" }).toString();
  const socket = new Socket(url.toString(), { headers: { authorization: `Bearer ${TOKEN}` } });
  socket.binaryType = "arraybuffer";
  try {
    const output = await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("the terminal sent nothing within 60s")), 60_000);
      socket.onmessage = (event) => {
        clearTimeout(timer);
        resolve(event.data);
      };
      socket.onerror = () => {
        clearTimeout(timer);
        reject(new Error("the terminal websocket failed"));
      };
    });
    expect(typeof output === "string" ? output.length : (output as ArrayBuffer).byteLength).toBeGreaterThan(0);
  } finally {
    socket.close();
  }
}

describe.skipIf(!live)(`${PROVIDER} machine, live`, () => {
  beforeAll(async () => {
    if (!driver) throw new Error(`${PROVIDER} is not in CLOUD_PROVIDERS (src/drivers.ts)`);
    const saved = await api("POST", "/providers", { provider: PROVIDER, name, key: KEY });
    expect(saved.status).toBe(201);
  });

  afterAll(async () => {
    // Destroy whatever this run left at the provider, then remove the machine and the key it used.
    if (machineId) {
      for (const sandbox of await ownSandboxes().catch(() => [])) await driver!.destroy(KEY!, sandbox.id).catch(() => undefined);
      await api("DELETE", `/machines/${machineId}`).catch(() => undefined);
    }
    await api("DELETE", `/providers/${PROVIDER}?name=${name}`).catch(() => undefined);
  });

  it("creates, checks, pauses, resumes, opens a terminal and deletes a machine, and the provider has no sandbox left", async () => {
    const created = await api("POST", "/machines", { name, provider: PROVIDER, connection: name });
    expect(created.status).toBe(201);
    expect(created.json.state).toBeNull();
    machineId = created.json.id;

    const first = await api("POST", `/machines/${machineId}/check`);
    expect(first.json).toMatchObject({ state: "running", ok: true });
    expect(await ownSandboxes()).toHaveLength(1);

    expect((await api("POST", `/machines/${machineId}/pause`)).json.state).toBe("paused");
    expect((await api("POST", `/machines/${machineId}/resume`)).json.state).toBe("running");

    const second = await api("POST", `/machines/${machineId}/check`);
    expect(second.json).toMatchObject({ state: "running", ok: true });

    // A headless provider has no terminal (src/agent37.ts): its sessions run by turns, which the turn tests cover.
    if (driver!.openPty !== undefined) await readTerminal();

    expect((await api("DELETE", `/machines/${machineId}`)).status).toBe(200);
    expect(await ownSandboxes()).toHaveLength(0);
    machineId = undefined;
  }, 600_000);
});
