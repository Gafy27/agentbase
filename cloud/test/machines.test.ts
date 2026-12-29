import { OWNER_PASSWORD, OWNER_ID } from "./owner";
// P2.4: machines on E2B. The provider is replaced by an in-memory fake, so these tests show what the Worker asks of E2B and what it
// stores, not what E2B answers. test/live/provider.test.ts is the test against the real provider.
import { SELF, env, fetchMock, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userObject } from "../src/access";
import { loadSettings, vaultKeyring } from "../src/settings";
import { sealColumn } from "../src/vault";

type Listed = { id: string; state: "running" | "paused"; metadata: Record<string, string> };

// The fake E2B. Every call the Worker makes is recorded, and `sandboxes` is what E2B would list.
const fake = vi.hoisted(() => {
  const sandboxes = new Map<string, Listed>();
  const calls: string[] = [];
  /** The size each create was asked for, in order. */
  const sizes: unknown[] = [];
  let seq = 0;
  const driver = {
    timeout: { min: 1, max: 1440 },
    sizes: { pairs: [[2, 4], [4, 8]] },
    async create(_key: string, options: { metadata: Record<string, string>; size: unknown }) {
      calls.push("create");
      sizes.push(options.size);
      const id = `sbx_${++seq}`;
      sandboxes.set(id, { id, state: "running", metadata: options.metadata });
      return id;
    },
    async pause(_key: string, id: string) {
      calls.push("pause");
      sandboxes.get(id)!.state = "paused";
    },
    async resume(_key: string, id: string) {
      calls.push("resume");
      sandboxes.get(id)!.state = "running";
    },
    async destroy(_key: string, id: string) {
      calls.push("destroy");
      sandboxes.delete(id);
    },
    async list(_key: string) {
      calls.push("list");
      return [...sandboxes.values()];
    },
    async run(_key: string, id: string, command: string) {
      calls.push(`run:${command}`);
      if (!sandboxes.has(id)) throw new Error("gone");
      sandboxes.get(id)!.state = "running";
      return "ok\n";
    },
    isGone: () => false,
  };
  return { sandboxes, calls, sizes, driver };
});

vi.mock("../src/e2b", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/e2b")>()),
  e2b: fake.driver,
}));

const ORIGIN = "http://localhost:8787";
const E2B_KEY = "e2b_NOTAREALKEY_0123456789abcdef0123456789";

beforeEach(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
  fake.sandboxes.clear();
  fake.calls.length = 0;
  fake.sizes.length = 0;
});
afterEach(() => {
  fetchMock.deactivate();
  vi.restoreAllMocks();
});

async function signIn(user: string): Promise<string> {
  const res = await SELF.fetch(`${ORIGIN}/auth/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: OWNER_PASSWORD }),
  });
  return ((await res.json()) as { session: string }).session;
}

function call(token: string, method: string, path: string, body?: unknown) {
  return SELF.fetch(`${ORIGIN}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body !== undefined && { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** Saves an E2B key straight into the user's object, sealed the way POST /providers seals it. The route itself is tested elsewhere. */
async function saveKey(user: string, key = E2B_KEY, name = "default"): Promise<void> {
  const keyring = vaultKeyring(loadSettings(env));
  const sealed = sealColumn(keyring, key);
  await runInDurableObject(userObject(env, user), (_instance, state) => {
    state.storage.sql.exec(
      "INSERT INTO sandbox_connections (user_id, provider, name, sealed, key_id) VALUES (?, 'e2b', ?, ?, ?)",
      user,
      name,
      new Uint8Array(sealed.sealed),
      sealed.key_id,
    );
  });
}

async function createMachine(token: string, name: string, extra: object = {}) {
  const res = await call(token, "POST", "/machines", { provider: "e2b", name, ...extra });
  return { res, body: (await res.json()) as Record<string, unknown> };
}

describe("machine records", () => {
  it("creating a machine makes no sandbox: the sandbox is created on first use", async () => {
    const token = await signIn(OWNER_ID);
    const { res, body } = await createMachine(token, "dev");
    expect(res.status).toBe(201);
    expect(body).toMatchObject({ id: expect.any(String), name: "dev", provider: "e2b", cpu: null, memory_gib: null, state: "paused", kind: "sandbox", paired_ades: [], timeout_minutes: 30 });
    expect(Object.keys(body)).not.toContain("provider_sandbox_id");
    expect(fake.calls).toEqual([]);
  });

  it("a name the user already has on a live machine is a 409", async () => {
    const token = await signIn(OWNER_ID);
    await createMachine(token, "dup");
    expect((await createMachine(token, "dup")).res.status).toBe(409);
  });

  it("device is not a provider the cloud runs yet: 400", async () => {
    const token = await signIn(OWNER_ID);
    expect((await createMachine(token, "laptop", { provider: "device" })).res.status).toBe(400);
  });

  it("a timeout outside E2B's limits is a 400 that names the field", async () => {
    const token = await signIn(OWNER_ID);
    const res = await createMachine(token, "long", { timeout_minutes: 1441 });
    expect(res.res.status).toBe(400);
    expect(res.body.error).toMatch(/^invalid request: timeout_minutes/);
  });

  it("a machine name must be a slug", async () => {
    const token = await signIn(OWNER_ID);
    expect((await createMachine(token, "Not A Slug")).res.status).toBe(400);
  });

  it("a machines:read token cannot create a machine", async () => {
    const owner = await signIn(OWNER_ID);
    const made = await call(owner, "POST", "/tokens", { name: "reader", scopes: ["machines:read"] });
    const reader = ((await made.json()) as { token: string }).token;
    expect((await call(reader, "POST", "/machines", { name: "nope" })).status).toBe(403);
  });

});

describe("machine sizes", () => {
  it("a machine is made with a size its provider allows, the size is shown, and the first start asks for it", async () => {
    const token = await signIn(OWNER_ID);
    await saveKey(OWNER_ID);
    const { res, body } = await createMachine(token, "big", { cpu: 4, memory_gib: 8 });
    expect(res.status).toBe(201);
    expect(body).toMatchObject({ cpu: 4, memory_gib: 8 });
    expect(await (await call(token, "GET", "/machines/big")).json()).toMatchObject({ cpu: 4, memory_gib: 8 });

    await call(token, "POST", "/machines/big/resume");
    expect(fake.sizes).toEqual([{ cpu: 4, memory_gib: 8 }]);
  });

  it("a size the provider does not allow is a 400 that says which sizes it does", async () => {
    const token = await signIn(OWNER_ID);
    const { res, body } = await createMachine(token, "odd", { cpu: 3, memory_gib: 4 });
    expect(res.status).toBe(400);
    expect(JSON.stringify(body)).toContain("3 vCPU with 4 GiB is not an allowed size; allowed sizes are 2 vCPU with 4 GiB; 4 vCPU with 8 GiB");
  });

  it("cpu without memory is a 400, since a pair is both values or neither", async () => {
    const token = await signIn(OWNER_ID);
    const { res, body } = await createMachine(token, "half", { cpu: 2 });
    expect(res.status).toBe(400);
    expect(JSON.stringify(body)).toContain("must be set together");
  });
});

describe("sandbox lifecycle", () => {
  it("resume without a saved E2B key is a 409, and nothing is created", async () => {
    const token = await signIn(OWNER_ID);
    const { body } = await createMachine(token, "keyless");
    const res = await call(token, "POST", `/machines/${body.name}/resume`);
    expect(res.status).toBe(409);
    expect(fake.calls).toEqual([]);
  });

  it("the first start creates the sandbox once, and tags the sandbox with the machine", async () => {
    const token = await signIn(OWNER_ID);
    await saveKey(OWNER_ID);
    const { body } = await createMachine(token, "box");

    const first = await (await call(token, "POST", `/machines/${body.name}/resume`)).json();
    expect(first).toMatchObject({ id: body.id, name: "box", state: "running" });
    expect(fake.calls).toEqual(["create"]);
    const [sandbox] = [...fake.sandboxes.values()];
    expect(sandbox.metadata).toEqual({ agentbase_machine: body.id });

    await call(token, "POST", `/machines/${body.name}/resume`);
    expect(fake.calls.filter((c) => c === "create")).toHaveLength(1);
  });

  it("pause and resume move the sandbox between paused and running, and repeating a pause changes nothing", async () => {
    const token = await signIn(OWNER_ID);
    await saveKey(OWNER_ID);
    const { body } = await createMachine(token, "cycle");
    await call(token, "POST", `/machines/${body.name}/resume`);

    const paused = await (await call(token, "POST", `/machines/${body.name}/pause`)).json();
    expect(paused).toMatchObject({ state: "paused" });
    await call(token, "POST", `/machines/${body.name}/pause`);
    expect(fake.calls.filter((c) => c === "pause")).toHaveLength(1);

    const resumed = await (await call(token, "POST", `/machines/${body.name}/resume`)).json();
    expect(resumed).toMatchObject({ state: "running" });
    expect(fake.calls).toContain("resume");
  });

  it("delete destroys the sandbox first, then hides the machine", async () => {
    const token = await signIn(OWNER_ID);
    await saveKey(OWNER_ID);
    const { body } = await createMachine(token, "gone");
    await call(token, "POST", `/machines/${body.name}/resume`);

    const res = await call(token, "DELETE", `/machines/${body.name}`);
    expect(res.status).toBe(204);
    expect(fake.sandboxes.size).toBe(0);
    expect((await call(token, "GET", `/machines/${body.name}`)).status).toBe(404);
    expect(await (await call(token, "GET", "/machines")).json()).toEqual([]);
  });

  it("a machine with a sandbox is kept when the provider refuses the destroy", async () => {
    const token = await signIn(OWNER_ID);
    await saveKey(OWNER_ID);
    const { body } = await createMachine(token, "keep");
    await call(token, "POST", `/machines/${body.name}/resume`);
    const destroy = fake.driver.destroy;
    fake.driver.destroy = async () => {
      throw new Error("refused");
    };
    try {
      expect((await call(token, "DELETE", `/machines/${body.name}`)).status).toBe(502);
      expect((await call(token, "GET", `/machines/${body.name}`)).status).toBe(200);
    } finally {
      fake.driver.destroy = destroy;
    }
  });
});

describe("provider state on a cold object", () => {
  it("a read takes the state the provider reports, and a later read does not ask again", async () => {
    const token = await signIn(OWNER_ID);
    await saveKey(OWNER_ID);
    const { body } = await createMachine(token, "synced");
    await call(token, "POST", `/machines/${body.name}/resume`);

    // The provider paused the sandbox on its own, for example at its timeout.
    for (const sandbox of fake.sandboxes.values()) sandbox.state = "paused";
    fake.calls.length = 0;

    const [machine] = (await (await call(token, "GET", "/machines")).json()) as Record<string, unknown>[];
    expect(machine).toMatchObject({ name: "synced", state: "paused" });
    expect(fake.calls).toEqual(["list"]);

    await call(token, "GET", "/machines");
    expect(fake.calls).toEqual(["list"]);
  });

  it("when the provider cannot be read, the list still answers and the next request reads again", async () => {
    const token = await signIn(OWNER_ID);
    await saveKey(OWNER_ID);
    const { body } = await createMachine(token, "stored");
    await call(token, "POST", `/machines/${body.name}/resume`);

    const list = fake.driver.list;
    fake.driver.list = async () => {
      throw new Error("unreachable");
    };
    try {
      const [machine] = (await (await call(token, "GET", "/machines")).json()) as Record<string, unknown>[];
      expect(machine).toMatchObject({ name: "stored", state: "running" });
    } finally {
      fake.driver.list = list;
    }

    // The claim was given back, so this read reaches the provider again.
    fake.calls.length = 0;
    await call(token, "GET", "/machines");
    expect(fake.calls).toEqual(["list"]);
  });

  it("a machine the provider no longer lists is destroyed", async () => {
    const token = await signIn(OWNER_ID);
    await saveKey(OWNER_ID);
    const { body } = await createMachine(token, "vanished");
    await call(token, "POST", `/machines/${body.name}/resume`);
    fake.sandboxes.clear();

    expect(await (await call(token, "GET", "/machines")).json()).toEqual([]);
    expect((await call(token, "GET", `/machines/${body.name}`)).status).toBe(404);
  });
});

describe("catalogues", () => {
  it("lists every provider in CLOUD_PROVIDERS order, with the sizes it allows (src/sandbox/sizes.ts); InstaBox and Daytona fix theirs", async () => {
    const token = await signIn(OWNER_ID);
    const res = await call(token, "GET", "/sandbox-providers");
    const listed = (await res.json()) as { name: string; sizes: unknown }[];
    expect(listed.map((p) => p.name)).toEqual(["e2b", "agent37", "vercel", "freestyle", "boxd", "boat", "instabox", "daytona"]);
    expect(Object.fromEntries(listed.map((p) => [p.name, p.sizes]))).toMatchObject({
      e2b: { pairs: [[2, 4], [4, 8]] },
      freestyle: { cpu: [1, 32], memory: [1, 64] },
      instabox: { fixed: true },
      daytona: { fixed: true },
    });
  });

  it("lists the agents with the names the local API uses", async () => {
    const token = await signIn(OWNER_ID);
    const agents = (await (await call(token, "GET", "/agents")).json()) as { name: string; provider: string }[];
    expect(agents.map((agent) => agent.name)).toEqual(["claude-code", "codex", "grok"]);
    expect(agents.map((agent) => agent.provider)).toEqual(["anthropic", "openai", "xai"]);
  });
});

// P6.2 quotas. The defaults are QUOTA_MACHINES 10 and QUOTA_LIVE_SANDBOXES 3 (src/settings.ts). A quota refusal is a 429 that names the quota.
describe("quotas", () => {
  it("the 11th machine is a 429 that names the quota, and deleting one lets the next one through", async () => {
    const token = await signIn(OWNER_ID);
    const made: string[] = [];
    for (let i = 0; i < 10; i++) made.push((await createMachine(token, `m${i}`)).body.name as string);

    const refused = await createMachine(token, "m10");
    expect(refused.res.status).toBe(429);
    expect(refused.body).toMatchObject({ error: "quota", quota: "machines", limit: 10 });
    expect(refused.body.request_id).toBe(refused.res.headers.get("x-request-id"));

    expect((await call(token, "DELETE", `/machines/${made[0]}`)).status).toBe(204);
    expect((await createMachine(token, "m10")).res.status).toBe(201);
  });

  it("a sandbox past the live limit is a 429 on the start, and pausing one lets the next start through", async () => {
    const token = await signIn(OWNER_ID);
    await saveKey(OWNER_ID);
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) ids.push((await createMachine(token, `box${i}`)).body.name as string);

    for (let i = 0; i < 3; i++) expect((await call(token, "POST", `/machines/${ids[i]}/resume`)).status).toBe(200);
    const refused = await call(token, "POST", `/machines/${ids[3]}/resume`);
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({ error: "quota", quota: "live_sandboxes", limit: 3 });
    expect(fake.calls.filter((c) => c === "create")).toHaveLength(3);

    expect((await call(token, "POST", `/machines/${ids[0]}/pause`)).status).toBe(200);
    expect((await call(token, "POST", `/machines/${ids[3]}/resume`)).status).toBe(200);
  });
});
