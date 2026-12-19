import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { statementsOf } from "../src/db";
import schema from "../src/schema.generated";
import fixture from "./fixture.json";

const auth = { authorization: "Bearer test-token" };
const post = (path: string, body: unknown) =>
  SELF.fetch(`https://spike${path}`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(body) });
const get = (path: string) => SELF.fetch(`https://spike${path}`, { headers: auth });

describe("schema splitting", () => {
  it("splits the real schema into one statement per DDL, ignoring commented semicolons", () => {
    const statements = statementsOf(schema);
    const creates = statements.filter((s) => /^CREATE/.test(s));
    expect(creates.length).toBe((schema.match(/^CREATE/gm) ?? []).length);
    expect(statements.every((s) => !s.includes("--"))).toBe(true);
  });
});

describe("worker + durable object store", () => {
  it("answers health", async () => {
    const res = await get("/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("creates and lists machines for one user", async () => {
    const user = "user-a-" + crypto.randomUUID();
    const created = await post(`/users/${user}/machines`, { name: "dev", provider: "e2b" });
    expect(created.status).toBe(201);
    const machine = (await created.json()) as { id: string; name: string };
    expect(machine.name).toBe("dev");

    const listed = (await (await get(`/users/${user}/machines`)).json()) as { name: string }[];
    expect(listed.map((m) => m.name)).toEqual(["dev"]);
  });

  it("isolates users: another user's Durable Object sees no machines", async () => {
    const a = "user-iso-a-" + crypto.randomUUID();
    const b = "user-iso-b-" + crypto.randomUUID();
    await post(`/users/${a}/machines`, { name: "only-a", provider: "e2b" });
    expect(await (await get(`/users/${b}/machines`)).json()).toEqual([]);
  });

  it("enforces the schema's unique machine name per user", async () => {
    const user = "user-dup-" + crypto.randomUUID();
    expect((await post(`/users/${user}/machines`, { name: "same", provider: "e2b" })).status).toBe(201);
    const dup = await post(`/users/${user}/machines`, { name: "same", provider: "e2b" });
    expect(dup.status).toBe(409);
    expect(((await dup.json()) as { error: string }).error).toMatch(/UNIQUE constraint/);
  });

  it("stores a sealed secret and opens it, without returning the plaintext", async () => {
    const user = "user-sec-" + crypto.randomUUID();
    const put = await SELF.fetch(`https://spike/users/${user}/connections/e2b/default`, { method: "PUT", headers: auth, body: fixture.plain });
    expect(put.status).toBe(200);
    const got = await get(`/users/${user}/connections/e2b/default`);
    expect(await got.json()).toEqual({ opens: true, length: fixture.plain.length });
  });

  it("rejects requests without the bearer token", async () => {
    expect((await SELF.fetch("https://spike/users/x/machines")).status).toBe(401);
    expect((await SELF.fetch("https://spike/users/x/machines", { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
  });

  it("returns 404 for a missing secret", async () => {
    expect((await get(`/users/nobody/connections/e2b/default`)).status).toBe(404);
  });

  it("stores the sealed bytes, not the plaintext, in the object's SQLite", async () => {
    // The row a Durable Object holds must not contain the plaintext in any readable form.
    const user = "user-raw-" + crypto.randomUUID();
    await SELF.fetch(`https://spike/users/${user}/connections/e2b/raw`, { method: "PUT", headers: auth, body: "plain-marker-XYZ" });
    const stub = env.STORE.get(env.STORE.idFromName(user));
    const sealed = await stub.getConnection(user, "e2b", "raw");
    expect(sealed).not.toBeNull();
    expect(new TextDecoder().decode(sealed!)).not.toContain("plain-marker-XYZ");
  });

  it("seals and opens 200 values inside one request (CPU check for the free plan)", async () => {
    const res = await post("/bench?n=200", {});
    const body = (await res.json()) as { n: number; wallMs: number };
    expect(body.n).toBe(200);
    expect(typeof body.wallMs).toBe("number");
    console.log(`bench: 200 seal+open in ${body.wallMs} wall ms`);
  });
});
