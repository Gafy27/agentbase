// P6.1: key rotation. Each User object re-seals its own rows under the active key, in batches, and an old key can be removed once
// no row names it. Rows are written straight into the object, so the test controls every key and sees the storage, not a route.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { userObject } from "../src/access";
import { loadSettings, vaultKeyring } from "../src/settings";
import { openWith, sealColumn, type Keyring } from "../src/vault";
import fixture from "./fixture.json";

const OLD = { id: "old", key: Buffer.alloc(32, 1) };
const NEW = { id: "new", key: Buffer.alloc(32, 2) };
const oldRing: Keyring = { active: OLD, all: [OLD] };
/** Rotation as the deployment sees it: NEW is active, OLD is still there to open what it sealed. */
const rotating: Keyring = { active: NEW, all: [NEW, OLD] };
/** After rotation, OLD is removed from VAULT_KEYS. */
const removed: Keyring = { active: NEW, all: [NEW] };

/** Every sealed column in the object, with the column that names its key. */
const COLUMNS = [
  ["sandbox_connections", "sealed", "key_id"],
  ["subscriptions", "sealed", "key_id"],
  ["connections", "sealed", "sealed_key_id"],
  ["connections", "renewal", "renewal_key_id"],
  ["sign_ins", "device_code", "device_key_id"],
] as const;

const PLAINTEXTS = ["anthropic-key", "claude-login", "device-code", "e2b-key", "github-access", "github-refresh"].sort();

const uid = () => `user_01T${crypto.randomUUID().replace(/-/g, "")}`;
const stubOf = (user: string) => userObject(env, user);

/** One user with one sealed value in each column, sealed under `ring`. One of them is a local install's row with a NULL key id. */
async function seed(user: string, ring: Keyring, before?: (state: DurableObjectState) => void): Promise<void> {
  await runInDurableObject(stubOf(user), (_instance, state) => {
    const sql = state.storage.sql;
    sql.exec("INSERT INTO users (id) VALUES (?)", user);
    before?.(state);
    const put = (plain: string) => sealColumn(ring, plain);

    const e2b = put("e2b-key");
    sql.exec("INSERT INTO sandbox_connections (user_id, provider, name, sealed, key_id) VALUES (?, 'e2b', 'default', ?, ?)", user, e2b.sealed, e2b.key_id);
    const local = put("anthropic-key");
    sql.exec("INSERT INTO sandbox_connections (user_id, provider, name, sealed, key_id) VALUES (?, 'anthropic', 'default', ?, NULL)", user, local.sealed);

    const login = put("claude-login");
    sql.exec(
      "INSERT INTO subscriptions (user_id, provider, sealed, key_id, expires_at) VALUES (?, 'claude', ?, ?, '2030-01-01T00:00:00.000Z')",
      user,
      login.sealed,
      login.key_id,
    );

    const access = put("github-access");
    const refresh = put("github-refresh");
    sql.exec(
      "INSERT INTO connections (id, user_id, connector, account, sealed, sealed_key_id, details, expires_at, renewal, renewal_key_id) VALUES ('c1', ?, 'github', 'acct', ?, ?, '{}', '2030-01-01T00:00:00.000Z', ?, ?)",
      user,
      access.sealed,
      access.key_id,
      refresh.sealed,
      refresh.key_id,
    );

    const code = put("device-code");
    sql.exec(
      "INSERT INTO sign_ins (id, user_id, connector, base_url, client_id, device_code, device_key_id, interval_seconds, next_at, expires_at) VALUES ('s1', ?, 'github', 'https://github.com', 'Iv1', ?, ?, 5, '2030-01-01T00:00:00.000Z', '2030-01-01T00:10:00.000Z')",
      user,
      code.sealed,
      code.key_id,
    );
  });
}

/** Reads every sealed value in the object as storage holds it. Opens each with `keyring` only, so a value it cannot open shows as UNOPENED. */
function readBack(user: string, keyring: Keyring) {
  return runInDurableObject(stubOf(user), (_instance, state) => {
    const keyIds = new Set<string | null>();
    const plains: string[] = [];
    for (const [table, sealed, keyId] of COLUMNS) {
      for (const row of state.storage.sql.exec(`SELECT ${sealed} AS sealed, ${keyId} AS key_id FROM ${table}`).toArray()) {
        const keyOfRow = row.key_id as string | null;
        keyIds.add(keyOfRow);
        plains.push(openWith(keyring, new Uint8Array(row.sealed as ArrayBuffer), keyOfRow) ?? "UNOPENED");
      }
    }
    return { keyIds: [...keyIds].sort(), plains: plains.sort() };
  });
}

describe("key rotation (P6.1)", () => {
  it("re-seals every row under the active key in batches, and then the old key can be removed", async () => {
    const user = uid();
    await seed(user, oldRing);

    // Two rows per batch: six rows over three runs, as the alarm would run them.
    // Capped, so a job that never finishes fails the assertions below rather than hanging the run.
    const results = await runInDurableObject(stubOf(user), (instance) => {
      const runs = [];
      for (let attempt = 0; attempt < 10; attempt++) {
        const run = instance.rotateBatch(rotating, 2);
        runs.push(run);
        if (run.resealed === 0 || run.remaining === 0) break;
      }
      return runs;
    });
    expect(results.map((run) => run.resealed)).toEqual([2, 2, 2]);
    expect(results.at(-1)?.remaining).toBe(0);

    // Every row names the new key, and every value still opens, so OLD can leave VAULT_KEYS.
    expect(await readBack(user, removed)).toEqual({ keyIds: ["new"], plains: PLAINTEXTS });
  });

  it("a row no key opens is counted and left alone, and it does not hide the rows behind it", async () => {
    const user = uid();
    const LOST = { id: "lost", key: Buffer.alloc(32, 9) };
    // Written before the other rows, so it is first in its column: the one a plain LIMIT would keep re-reading.
    await seed(user, oldRing, (state) => {
      const lost = sealColumn({ active: LOST, all: [LOST] }, "lost-value");
      state.storage.sql.exec(
        "INSERT INTO sandbox_connections (user_id, provider, name, sealed, key_id) VALUES (?, 'lost', 'default', ?, ?)",
        user,
        lost.sealed,
        lost.key_id,
      );
    });

    // One row per run: the unopenable row is passed over inside the run, so the next readable row is still re-sealed.
    const first = await runInDurableObject(stubOf(user), (instance) => instance.rotateBatch(rotating, 1));
    expect(first).toEqual({ resealed: 1, unreadable: 1, remaining: 6 });

    const rest = await runInDurableObject(stubOf(user), (instance) => instance.rotateBatch(rotating, 50));
    expect(rest).toEqual({ resealed: 5, unreadable: 1, remaining: 1 });

    // Only the unopenable row is left. A run that re-seals nothing is the signal the job stops on.
    const idle = await runInDurableObject(stubOf(user), (instance) => instance.rotateBatch(rotating, 50));
    expect(idle).toEqual({ resealed: 0, unreadable: 1, remaining: 1 });

    expect(await readBack(user, removed)).toEqual({ keyIds: ["lost", "new"], plains: [...PLAINTEXTS, "UNOPENED"].sort() });
  });

  it("the job's alarm uses the deployment's keys and finishes in one run for a small object", async () => {
    const user = uid();
    const fixtureKey = Buffer.from(fixture.key64, "base64");
    // Sealed under test-0, a key the deployment still holds. The deployment's active key is test-1.
    await seed(user, { active: { id: "test-0", key: fixtureKey }, all: [{ id: "test-0", key: fixtureKey }] });

    // Calls the alarm handler itself. The pool's alarm runner needs a scheduled alarm, and scheduling one here would
    // persist outside the test's isolated storage.
    await runInDurableObject(stubOf(user), (instance) => instance.alarm());

    const deployment = vaultKeyring(loadSettings(env));
    expect(await readBack(user, { active: deployment.active, all: [deployment.active] })).toEqual({ keyIds: ["test-1"], plains: PLAINTEXTS });
    // Rotation is done, so the alarm is the account's next backup, a day out (P6.3), and not another rotation run.
    const alarm = await runInDurableObject(stubOf(user), async (_instance, state) => state.storage.getAlarm());
    expect(alarm).toBeGreaterThan(Date.now() + 23 * 60 * 60 * 1000);
  });
});
