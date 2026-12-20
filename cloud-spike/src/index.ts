// Spike: one Durable Object per user. Each runs the control plane's real schema (src/storage/schema.sql) on its own SQLite
// storage. The Worker seals secrets with WebCrypto before they reach the object, so the object never holds a plaintext secret.
import { DurableObject } from "cloudflare:workers";
import schema from "./schema.generated";
import { SqlDb } from "./db";
import { importKey, open, seal } from "./vault";

export interface Env {
  STORE: DurableObjectNamespace<Store>;
  /** base64 of 32 random bytes, the same sealKey format config.json uses. Set with `wrangler secret put` in a real deploy. */
  SEAL_KEY: string;
  /** Bearer token every route but /health requires. Set with `wrangler secret put API_TOKEN` in a deploy. */
  API_TOKEN?: string;
  /** E2B API key, for the provider spike only. Set with `wrangler secret put E2B_API_KEY`. */
  E2B_API_KEY?: string;
}

export class Store extends DurableObject<Env> {
  private readonly db: SqlDb;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = new SqlDb(ctx.storage.sql, (fn) => ctx.storage.transactionSync(fn));
    // Migrations run before any request is served, the same as migrate() on every start in src/storage/store.ts.
    ctx.blockConcurrencyWhile(async () => this.db.exec(schema));
  }

  /** Makes sure the user row exists, as the control plane does before it writes anything for a user. */
  private ensureUser(userId: string): void {
    this.db.run("INSERT OR IGNORE INTO users (id) VALUES (?)", [userId]);
  }

  createMachine(userId: string, name: string, provider: string): Record<string, unknown> {
    this.ensureUser(userId);
    const id = crypto.randomUUID();
    this.db.run(
      "INSERT INTO machines (id, user_id, name, provider, timeout_minutes) VALUES (?, ?, ?, ?, ?)",
      [id, userId, name, provider, 30],
    );
    return this.db.query("SELECT id, name, provider, timeout_minutes FROM machines WHERE id = ?", [id])[0];
  }

  listMachines(userId: string): Record<string, unknown>[] {
    return this.db.query("SELECT id, name, provider FROM machines WHERE user_id = ? ORDER BY created_at", [userId]);
  }

  putConnection(userId: string, provider: string, name: string, sealed: Uint8Array): void {
    this.ensureUser(userId);
    this.db.run(
      "INSERT INTO sandbox_connections (user_id, provider, name, sealed) VALUES (?, ?, ?, ?) ON CONFLICT (user_id, provider, name) DO UPDATE SET sealed = excluded.sealed",
      [userId, provider, name, sealed],
    );
  }

  getConnection(userId: string, provider: string, name: string): Uint8Array | null {
    const [row] = this.db.query("SELECT sealed FROM sandbox_connections WHERE user_id = ? AND provider = ? AND name = ?", [userId, provider, name]);
    return row ? new Uint8Array(row.sealed as ArrayBuffer) : null;
  }
}

const json = (body: unknown, status = 200) => Response.json(body, { status });

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);
    if (request.method === "GET" && url.pathname === "/health") return json({ ok: true });

    // Without a token configured, nothing but /health answers. A deployed copy must set API_TOKEN.
    if (!env.API_TOKEN || request.headers.get("authorization") !== `Bearer ${env.API_TOKEN}`) {
      return json({ error: "unauthorized" }, 401);
    }

    if (!env.SEAL_KEY) return json({ error: "SEAL_KEY is not set (see .dev.vars.example)" }, 500);
    const key = await importKey(env.SEAL_KEY);

    // Two-part paths: /users/:id/machines and /users/:id/connections/:provider/:name
    if (parts[0] === "users" && parts[1]) {
      const stub = env.STORE.get(env.STORE.idFromName(parts[1]));
      const userId = parts[1];

      if (parts[2] === "machines" && request.method === "POST") {
        const { name, provider } = (await request.json()) as { name: string; provider: string };
        try {
          return json(await stub.createMachine(userId, name, provider), 201);
        } catch (err) {
          // The schema's unique index rejects a second live machine with the same name. That is a conflict, not a server error.
          return json({ error: (err as Error).message }, 409);
        }
      }
      if (parts[2] === "machines" && request.method === "GET") {
        return json(await stub.listMachines(userId));
      }
      if (parts[2] === "connections" && parts[3] && parts[4]) {
        const [provider, name] = [parts[3], parts[4]];
        if (request.method === "PUT") {
          const plain = await request.text();
          await stub.putConnection(userId, provider, name, await seal(key, plain));
          return json({ stored: true });
        }
        if (request.method === "GET") {
          const sealed = await stub.getConnection(userId, provider, name);
          if (!sealed) return json({ error: "not found" }, 404);
          // Proves the stored bytes open with the key. The plaintext is not returned, the same rule as the control plane's API.
          const length = (await open(key, sealed)).length;
          return json({ opens: true, length });
        }
      }
    }

    // Provider spike: a full E2B sandbox lifecycle, from inside the Worker.
    if (request.method === "POST" && url.pathname === "/e2b/smoke") {
      if (!env.E2B_API_KEY) return json({ error: "E2B_API_KEY is not set" }, 500);
      // Imported here, not at the top: the E2B SDK needs nodejs_compat, and the test pool does not load it, so a top-level import would break every test.
      const { e2bLifecycle } = await import("./e2b");
      return json(await e2bLifecycle(env.E2B_API_KEY));
    }

    // CPU check for the free plan's per-request limit: seal and open N values in one request, report the wall time.
    if (request.method === "POST" && url.pathname === "/bench") {
      const n = Math.min(Number(url.searchParams.get("n") ?? 200), 2000);
      const started = performance.now();
      for (let i = 0; i < n; i++) await open(key, await seal(key, "x".repeat(256)));
      return json({ n, wallMs: Math.round(performance.now() - started) });
    }

    return json({ error: "not found" }, 404);
  },
};
