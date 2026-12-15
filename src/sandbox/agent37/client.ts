// A typed client for Agent37's API (https://www.agent37.com/docs/agents-api). Agent37 publishes no TypeScript SDK, so the calls agentbase makes
// are written here, each answer checked against its schema. The control plane (instances, ports, snapshots, templates) takes the key as a
// bearer token; commands go to a separate endpoint that takes it in X-Agent37-Key.

import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { Config } from "../../config.ts";

/**
 * The error codes Agent37 documents as safe to send again: the request did nothing (no capacity, a waking instance, a busy host). Any other
 * failure is thrown as it is, so a create is never sent twice for a reason that might have made an instance.
 */
const RETRYABLE = new Set([
  "no_capacity", "rate_limited", "try_again", "provisioning_failed", "container_unreachable", "upstream_unreachable", "host_mesh_not_ready",
  "wake_timeout", "wake_failed", "instance_saturated", "upstream_timeout", "capacity_unavailable",
]);

/** An error answer from Agent37: its HTTP status and its machine-readable code. */
export class Agent37Error extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(`Agent37 ${status} ${code}: ${message}`);
    this.status = status;
    this.code = code;
  }
}

/** Agent37 writes an error as `{ error: { code, message } }`, and some transport errors as `{ error: "<code>" }`. */
const ErrorBody = z.object({
  error: z.union([z.string(), z.object({ code: z.string(), message: z.string().optional(), detail: z.unknown().optional() })]),
});

const Status = z.enum([
  "provisioning", "running", "stopping", "stopped", "starting", "restarting", "updating", "sleeping", "waking", "failed", "deleting", "deleted",
]);
export type Agent37Status = z.infer<typeof Status>;

const PublicPort = z.object({ port: z.number().int(), url: z.url() });
export const Instance = z.object({
  id: z.string().min(1),
  // An unknown status is kept as text: the listing reads only the ones it knows, and a new one Agent37 adds breaks nothing.
  status: z.union([Status, z.string()]),
  metadata: z.record(z.string(), z.unknown()).nullable().optional(),
  public_ports: z.array(PublicPort.partial().passthrough()).nullable().optional(),
});
export type Instance = z.infer<typeof Instance>;

const ExecResult = z.object({ exit_code: z.number().int().nullable(), stdout: z.string(), stderr: z.string(), truncated: z.boolean().optional() });
const Template = z.object({ name: z.string(), status: z.string(), error: z.unknown().optional() });

export interface CreateInstance {
  template: string;
  resources?: { cpu: number; memory: number };
  type: string;
  region: string;
  metadata?: Record<string, string>;
}

export interface Agent37Options {
  /** Each request's deadline. */
  requestMs: number;
  /** Sends of a request that Agent37 answered with a retryable code, after the first. */
  retries: number;
  /** The wait before a retry when Agent37 gives no Retry-After. */
  retryAfterMs: number;
}

export const agent37Options = (cfg: Config): Agent37Options => ({
  requestMs: cfg.timeouts.providerCallSeconds * 1000,
  retries: cfg.agent37.retries,
  retryAfterMs: cfg.limits.retryAfterSeconds * 1000,
});

export function agent37Client(endpoints: { api: string; exec: string }, apiKey: string, o: Agent37Options) {
  /** One request, sent again while Agent37 answers with a retryable code. `retry` false sends it once whatever the answer. */
  async function call<T>(url: string, init: { method: string; body?: unknown; auth: "bearer" | "key" }, schema: z.ZodType<T> | null, retry = true): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(url, {
        method: init.method,
        headers: {
          ...(init.auth === "bearer" ? { authorization: `Bearer ${apiKey}` } : { "x-agent37-key": apiKey }),
          ...(init.body !== undefined && { "content-type": "application/json" }),
        },
        ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
        signal: AbortSignal.timeout(o.requestMs),
      });
      const text = await res.text();
      if (res.ok) return schema ? schema.parse(text ? JSON.parse(text) : {}) : (undefined as T);
      const error = errorOf(res.status, text);
      if (!retry || attempt >= o.retries || !RETRYABLE.has(error.code)) throw error;
      const after = Number(res.headers.get("retry-after"));
      await sleep(Number.isFinite(after) && after > 0 ? after * 1000 : o.retryAfterMs * (attempt + 1));
    }
  }
  const api = (path: string) => `${endpoints.api}${path}`;
  const instance = (id: string) => api(`/instances/${encodeURIComponent(id)}`);
  return {
    /** Answers once the instance is running (201). */
    create: (body: CreateInstance) => call(api("/instances"), { method: "POST", body, auth: "bearer" }, Instance),
    get: (id: string) => call(instance(id), { method: "GET", auth: "bearer" }, Instance),
    list: async () => (await call(api("/instances"), { method: "GET", auth: "bearer" }, z.object({ data: z.array(Instance) }))).data,
    delete: (id: string) => call(instance(id), { method: "DELETE", auth: "bearer" }, null),
    /** Sleeps the instance: its memory is kept, and a command or a start wakes it. */
    sleep: (id: string) => call(`${instance(id)}/sleep`, { method: "POST", auth: "bearer" }, null),
    /** Starts or wakes the instance. Agent37 may answer before it is running (202), so the caller waits on its status. */
    start: (id: string) => call(`${instance(id)}/start`, { method: "POST", auth: "bearer" }, null),
    /**
     * Runs a command to completion. `name` makes the request idempotent for five minutes, so a send repeated after a refusal runs the
     * command once. A non-zero exit is an answer, not an error.
     */
    exec: (id: string, command: string, user?: "root") =>
      call(
        `${endpoints.exec}/instances/${encodeURIComponent(id)}/exec`,
        { method: "POST", body: { command, name: randomUUID(), ...(user && { user }) }, auth: "key" },
        ExecResult,
      ),
    /** Publishes a port. A port published before is refused (409 public_port_exists); the instance's own list then has its address. */
    publishPort: async (id: string, port: number) => {
      try {
        return (await call(`${instance(id)}/public-ports`, { method: "POST", body: { port }, auth: "bearer" }, PublicPort.passthrough())).url;
      } catch (err) {
        if (!(err instanceof Agent37Error && err.code === "public_port_exists")) throw err;
        const known = (await call(instance(id), { method: "GET", auth: "bearer" }, Instance)).public_ports?.find((p) => p.port === port)?.url;
        if (!known) throw err;
        return known;
      }
    },
    /** Saves the instance's filesystem as a template under `name`, which starts out saving; `template` follows it. */
    snapshot: (id: string, name: string) =>
      call(`${instance(id)}/snapshot`, { method: "POST", body: { name, mode: "filesystem" }, auth: "bearer" }, Template.passthrough(), false),
    /** The template, or null when Agent37 has none of that name. */
    template: async (name: string) => {
      try {
        return await call(api(`/templates/${encodeURIComponent(name)}`), { method: "GET", auth: "bearer" }, Template.passthrough());
      } catch (err) {
        if (err instanceof Agent37Error && err.status === 404) return null;
        throw err;
      }
    },
  };
}
export type Agent37Client = ReturnType<typeof agent37Client>;

function errorOf(status: number, text: string): Agent37Error {
  let body: z.infer<typeof ErrorBody> | undefined;
  try {
    body = ErrorBody.parse(JSON.parse(text));
  } catch {
    return new Agent37Error(status, `http_${status}`, text.slice(0, 500));
  }
  return typeof body.error === "string"
    ? new Agent37Error(status, body.error, body.error)
    : new Agent37Error(status, body.error.code, body.error.message ?? body.error.code);
}
