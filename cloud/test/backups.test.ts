// P6.3: daily backups, retention, restore and account deletion. A backup is written by the object itself and read back from R2, so
// these tests see what the bucket holds and what the object's storage holds, not what a route claims.
import { SELF, env, fetchMock, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { backupKey, backupPrefix, openBackup } from "../src/backups";
import { loadSettings, settingsSchema, vaultKeyring } from "../src/settings";
import { openWith, seal, sealColumn } from "../src/vault";

const ORIGIN = "http://localhost:8787";
const WORKOS = "https://api.workos.com";
const VERIFIER = "v".repeat(43);
const OPERATOR = "operator-test-key-0123456789abcdef";
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const NOON = new Date("2026-12-20T12:00:00.000Z");

const uid = () => `user_01T${crypto.randomUUID().replace(/-/g, "")}`;
const emailFor = (user: string) => `${user.toLowerCase()}@example.test`;
const stubOf = (user: string) => env.USER.get(env.USER.idFromName(user));
const keyring = () => vaultKeyring(loadSettings(env));

interface SignedIn {
  user_id: string;
  session: string;
}

beforeEach(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});
afterEach(() => {
  fetchMock.deactivate();
});

/** A CLI sign-in: creates the account and its first token family, as the real route does. */
async function signIn(user = uid()): Promise<SignedIn> {
  fetchMock
    .get(WORKOS)
    .intercept({ path: "/user_management/authenticate", method: "POST" })
    .reply(200, { user: { id: user, email: emailFor(user) }, access_token: "not-used" });
  const res = await SELF.fetch(`${ORIGIN}/auth/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: "cli-code", code_verifier: VERIFIER, redirect_uri: "http://127.0.0.1:53123/callback" }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as SignedIn;
}

function call(method: string, path: string, token?: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  return SELF.fetch(`${ORIGIN}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

/** A call with the operator key, the only credential the operator routes take. */
function operator(path: string, body: unknown, key = OPERATOR): Promise<Response> {
  return SELF.fetch(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** Adds a sealed provider key, a machine, and an agent session on it, straight into the object. */
function addData(user: string): Promise<void> {
  return runInDurableObject(stubOf(user), (_instance, state) => {
    const sql = state.storage.sql;
    const sealed = sealColumn(keyring(), "e2b-key");
    sql.exec(
      "INSERT INTO sandbox_connections (user_id, provider, name, sealed, key_id) VALUES (?, 'e2b', 'default', ?, ?)",
      user,
      sealed.sealed,
      sealed.key_id,
    );
    sql.exec("INSERT INTO machines (id, user_id, name, provider, timeout_minutes) VALUES ('m1', ?, 'box', 'e2b', 60)", user);
    sql.exec("INSERT INTO agent_sessions (id, user_id, machine_id, agent) VALUES ('s1', ?, 'm1', 'claude')", user);
  });
}

/** Row counts in one user's object, read from storage. */
function rowCounts(user: string) {
  return runInDurableObject(stubOf(user), (_instance, state) => {
    const count = (table: string) => Number(state.storage.sql.exec(`SELECT COUNT(*) AS n FROM ${table}`).toArray()[0]?.n ?? 0);
    return { users: count("users"), machines: count("machines"), sandbox_connections: count("sandbox_connections"), tokens: count("tokens") };
  });
}

async function backupKeysOf(user: string): Promise<string[]> {
  return (await env.BACKUPS.list({ prefix: backupPrefix(user) })).objects.map((object) => object.key);
}

describe("daily backups (P6.3)", () => {
  it("a backup is one sealed file under the user's prefix: nothing in it is readable without a vault key", async () => {
    const user = uid();
    await signIn(user);
    await addData(user);

    const date = await runInDurableObject(stubOf(user), (instance) => instance.backupNow(30, NOON));
    expect(date).toBe("2026-12-20");

    const stored = await env.BACKUPS.get(backupKey(user, "2026-12-20"));
    expect(stored).not.toBeNull();
    const bytes = new Uint8Array(await stored!.arrayBuffer());
    const raw = Buffer.from(bytes).toString("latin1");
    // Neither a plaintext secret, the account's email, nor a table name shows through the seal.
    expect(raw).not.toContain("e2b-key");
    expect(raw).not.toContain(emailFor(user));
    expect(raw).not.toContain("sandbox_connections");

    const snap = openBackup(keyring(), bytes);
    expect(snap).not.toBeNull();
    expect(snap!.user_id).toBe(user);
    // The sealed provider key is still sealed inside the snapshot, under its own key.
    const [row] = snap!.tables.sandbox_connections;
    const blob = row.sealed as { blob: string };
    expect(openWith(keyring(), Buffer.from(blob.blob, "base64"), row.key_id as string)).toBe("e2b-key");
  });

  it("the alarm takes a backup that is due, then arms the next one a day later", async () => {
    const user = uid();
    await signIn(user);
    await runInDurableObject(stubOf(user), (_instance, state) => state.storage.kv.put("next_backup", Date.now() - 1000));

    await runInDurableObject(stubOf(user), (instance) => instance.alarm());

    expect(await backupKeysOf(user)).toHaveLength(1);
    const next = await runInDurableObject(stubOf(user), (_instance, state) => state.storage.kv.get<number>("next_backup"));
    expect(next).toBeGreaterThan(Date.now() + DAY_MS - 60_000);
    expect(next).toBeLessThanOrEqual(Date.now() + DAY_MS);
    expect(await runInDurableObject(stubOf(user), async (_instance, state) => state.storage.getAlarm())).toBe(next);
  });

  it("a backup that cannot be written is retried an hour later, and the alarm does not fail", async () => {
    // A user id this long makes the R2 key longer than R2 allows, so the write is refused. The job must log it and go on.
    const user = `user_${"x".repeat(1100)}`;
    await runInDurableObject(stubOf(user), (_instance, state) => {
      state.storage.sql.exec("INSERT INTO users (id) VALUES (?)", user);
      state.storage.kv.put("next_backup", Date.now() - 1000);
    });

    await runInDurableObject(stubOf(user), (instance) => instance.alarm());

    const next = await runInDurableObject(stubOf(user), (_instance, state) => state.storage.kv.get<number>("next_backup"));
    expect(next).toBeGreaterThan(Date.now() + HOUR_MS - 60_000);
    expect(next).toBeLessThanOrEqual(Date.now() + HOUR_MS);
  });

  it("the first sign-in arms the object's alarm for a backup a day out", async () => {
    const user = uid();
    await signIn(user);
    const alarm = await runInDurableObject(stubOf(user), async (_instance, state) => state.storage.getAlarm());
    expect(alarm).toBeGreaterThan(Date.now() + DAY_MS - 60_000);
  });

  it("retention deletes backups older than the window it is given, and keeps the rest", async () => {
    const user = uid();
    await signIn(user);
    for (const date of ["2026-11-10", "2026-12-01", "2026-12-15"]) await env.BACKUPS.put(backupKey(user, date), "{}");
    const other = backupKey(uid(), "2026-11-10");
    await env.BACKUPS.put(other, "{}");

    // Thirty days back from the 20th is the 20th of November: the 10th of November goes, the 1st of December stays.
    await runInDurableObject(stubOf(user), (instance) => instance.backupNow(30, NOON));
    expect((await backupKeysOf(user)).sort()).toEqual([backupKey(user, "2026-12-01"), backupKey(user, "2026-12-15"), backupKey(user, "2026-12-20")]);

    // A window of seven days drops the 1st of December; the window is the argument, not a constant.
    await runInDurableObject(stubOf(user), (instance) => instance.backupNow(7, NOON));
    expect((await backupKeysOf(user)).sort()).toEqual([backupKey(user, "2026-12-15"), backupKey(user, "2026-12-20")]);

    // A backup never touches another user's prefix. head() reads the metadata only: an unread R2 body keeps its file open, which
    // isolated storage cannot pop.
    expect(await env.BACKUPS.head(other)).not.toBeNull();
  });

  it("the retention setting defaults to 30 days and refuses a value below one", () => {
    expect(loadSettings(env).BACKUP_RETENTION_DAYS).toBe(30);
    expect(settingsSchema.safeParse({ ...env, BACKUP_RETENTION_DAYS: "0" }).success).toBe(false);
    expect(settingsSchema.safeParse({ ...env, BACKUP_RETENTION_DAYS: "14" }).success).toBe(true);
  });

  it("a user with no account has nothing to back up", async () => {
    const user = uid();
    const date = await runInDurableObject(stubOf(user), (instance) => instance.backupNow(30, NOON));
    expect(date).toBeNull();
    expect(await backupKeysOf(user)).toEqual([]);
  });
});

describe("restore (P6.3)", () => {
  it("a backup taken, the object wiped, then restored: the data is back, sealed values still open, and every device signs in again", async () => {
    const user = uid();
    const signed = await signIn(user);
    await addData(user);

    const taken = await operator("/operator/backup", { user_id: user });
    expect(taken.status).toBe(200);
    const { date } = (await taken.json()) as { date: string };

    await runInDurableObject(stubOf(user), (instance) => instance.wipe());
    expect(await rowCounts(user)).toEqual({ users: 0, machines: 0, sandbox_connections: 0, tokens: 0 });

    const restored = await operator("/operator/restore", { user_id: user, date, confirm: user });
    expect(restored.status).toBe(200);
    expect(await rowCounts(user)).toMatchObject({ users: 1, machines: 1, sandbox_connections: 1 });

    // The restored key still opens under the deployment's keyring: the backup held sealed bytes, not plaintext.
    const sealed = await runInDurableObject(stubOf(user), (_instance, state) =>
      state.storage.sql.exec("SELECT sealed, key_id FROM sandbox_connections").toArray()[0],
    );
    expect(openWith(keyring(), new Uint8Array(sealed!.sealed as ArrayBuffer), sealed!.key_id as string)).toBe("e2b-key");

    // The token from before the backup was revoked by the restore, so it is refused.
    expect((await call("GET", "/machines", signed.session)).status).toBe(401);
  });

  it("refuses while a turn is running, and changes nothing", async () => {
    const user = uid();
    await signIn(user);
    await addData(user);
    const { date } = (await (await operator("/operator/backup", { user_id: user })).json()) as { date: string };
    await runInDurableObject(stubOf(user), (_instance, state) => {
      state.storage.sql.exec("INSERT INTO turns (id, user_id, session, prompt, state) VALUES ('t1', ?, 's1', 'hello', 'running')", user);
    });

    const res = await operator("/operator/restore", { user_id: user, date, confirm: user });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "a turn is running" });

    const turns = await runInDurableObject(stubOf(user), (_instance, state) =>
      state.storage.sql.exec("SELECT state FROM turns").toArray(),
    );
    expect(turns).toEqual([{ state: "running" }]);
  });

  it("a backup of another schema is refused whole, and nothing is deleted", async () => {
    const user = uid();
    await signIn(user);
    await addData(user);

    const refusal = await runInDurableObject(stubOf(user), (instance) =>
      instance.restore({ format: 1, user_id: user, taken_at: NOON.toISOString(), tables: { no_such_table: [] } }),
    );
    expect(refusal).toBe("the backup has a table this schema lacks: no_such_table");
    expect(await rowCounts(user)).toMatchObject({ users: 1, machines: 1 });
  });

  it("a backup file that names another user is refused with 422", async () => {
    const user = uid();
    const other = uid();
    await signIn(user);
    const wrong = { format: 1, user_id: other, taken_at: NOON.toISOString(), tables: {} };
    await env.BACKUPS.put(backupKey(user, "2026-12-20"), new Uint8Array(seal(keyring().active.key, JSON.stringify(wrong))));

    const res = await operator("/operator/restore", { user_id: user, date: "2026-12-20", confirm: user });
    expect(res.status).toBe(422);
  });

  it("a backup that does not open under the vault keys is refused with 422", async () => {
    const user = uid();
    await signIn(user);
    await env.BACKUPS.put(backupKey(user, "2026-12-20"), new Uint8Array(64).fill(7));

    const res = await operator("/operator/restore", { user_id: user, date: "2026-12-20", confirm: user });
    expect(res.status).toBe(422);
  });

  it("a restore needs the user id typed twice, and a backup that exists", async () => {
    const user = uid();
    await signIn(user);
    expect((await operator("/operator/restore", { user_id: user, date: "2026-12-20", confirm: "someone-else" })).status).toBe(400);
    expect((await operator("/operator/restore", { user_id: user, date: "2026-12-20", confirm: user })).status).toBe(404);
  });
});

describe("operator routes (P6.3)", () => {
  it("refuse a user's token, a missing key and a wrong key", async () => {
    const user = uid();
    const signed = await signIn(user);
    expect((await operator("/operator/backup", { user_id: user }, signed.session)).status).toBe(401);
    expect((await operator("/operator/backup", { user_id: user }, "wrong-key")).status).toBe(401);
    expect((await call("POST", "/operator/backup", undefined, { user_id: user })).status).toBe(401);
  });

  it("backup now answers 404 for a user with no account", async () => {
    expect((await operator("/operator/backup", { user_id: uid() })).status).toBe(404);
  });
});

describe("account deletion removes backups (P6.3)", () => {
  it("every backup of the account is deleted, and another account's backups are not", async () => {
    const user = uid();
    const other = uid();
    const signed = await signIn(user);
    await signIn(other);
    await operator("/operator/backup", { user_id: user });
    await operator("/operator/backup", { user_id: other });
    expect(await backupKeysOf(user)).toHaveLength(1);

    const res = await call("DELETE", "/account", signed.session, { confirm: emailFor(user) });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ deleted: true, backups_left: [] });

    expect(await backupKeysOf(user)).toEqual([]);
    expect(await backupKeysOf(other)).toHaveLength(1);
  });
});
