// Agent37 (https://www.agent37.com/docs/agents-api), the Worker's driver (P7.1). An instance is a Linux sandbox made from a template. Sleep
// keeps its memory and its processes, and a start or a command wakes it. Agent37 publishes no SDK, so this calls its API over fetch, and
// every answer is parsed with zod before it is used. Its settings are the desktop's (src/sandbox/agent37/settings.ts). The agentbase image
// is a template saved from the recipe on the first connection that needs it, built in a builder instance that is deleted afterwards.
// Headless: no terminal and no ssh, so a session runs by turns.
import { z } from "zod";
import { Agent37Settings } from "../../src/sandbox/agent37/settings.ts";
import { ensureImage, memoryBuildLock, parseRecipe } from "../../src/sandbox/image.ts";
import { SANDBOX_SIZES } from "../../src/sandbox/sizes.ts";
import { waitFor } from "../../src/sandbox/wait.ts";
import { backgroundCommand, parsePid } from "./sdk-common";
import DOCKERFILE from "./image.generated.ts";
import type { CheckOutcome, ListedState, SandboxDriver } from "./e2b";

/** The Worker reads no environment for Agent37 yet, so it uses the schema's defaults. */
const settings = Agent37Settings.parse({});

/** The deadlines and waits, in ms. A call left waiting holds the request, so every one has a deadline. */
const TIMING = {
  call: 60_000,
  /** The wait before a retry when Agent37 gives no Retry-After. It grows with each retry. */
  retry: 1_000,
  /** A resume's wait for the instance to run. */
  run: 5 * 60_000,
  poll: 2_000,
  build: 30 * 60_000,
  buildPoll: 15_000,
} as const;

/** The codes Agent37 documents as safe to send again: the request did nothing. Any other failure is thrown as it is, so a create is never sent twice. */
const RetryableCode = z.enum([
  "no_capacity", "rate_limited", "try_again", "provisioning_failed", "container_unreachable", "upstream_unreachable", "host_mesh_not_ready",
  "wake_timeout", "wake_failed", "instance_saturated", "upstream_timeout", "capacity_unavailable",
]);

const Status = z.enum([
  "provisioning", "running", "stopping", "stopped", "starting", "restarting", "updating", "sleeping", "waking", "failed", "deleting", "deleted",
]);
type Status = z.infer<typeof Status>;

/**
 * The state a listing reports for each status. A status with no state (failed, deleting, deleted) is an instance that does not come back:
 * a listing leaves it out, and a resume refuses it. A transitional status reports the state it is heading to.
 */
const LISTED: Record<Status, ListedState | undefined> = {
  provisioning: "running", starting: "running", restarting: "running", updating: "running", waking: "running", running: "running",
  stopping: "paused", stopped: "paused", sleeping: "paused",
  failed: undefined, deleting: undefined, deleted: undefined,
};

const Instance = z.object({
  id: z.string().min(1),
  status: Status,
  metadata: z.record(z.string(), z.unknown()).nullish(),
  public_ports: z.array(z.looseObject({ port: z.number().int(), url: z.url() })).nullish(),
});
const ExecResult = z.object({ exit_code: z.number().int().nullable(), stdout: z.string(), stderr: z.string(), truncated: z.boolean().optional() });
const Template = z.looseObject({ name: z.string(), status: z.string() });
const PublicPort = z.looseObject({ url: z.url() });
/** Agent37 writes an error as `{ error: { code, message } }`, and some transport errors as `{ error: "<code>" }`. */
const ErrorBody = z.object({
  error: z.union([z.string(), z.object({ code: z.string(), message: z.string().optional() })]),
});

/** An error answer from Agent37: its HTTP status and its machine-readable code. */
export class Agent37Error extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(`Agent37 ${status} ${code}: ${message}`);
  }
}

function errorOf(status: number, text: string): Agent37Error {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    // Not JSON: the text is the message.
  }
  const parsed = ErrorBody.safeParse(body);
  if (!parsed.success) return new Agent37Error(status, `http_${status}`, text.slice(0, 500));
  const { error } = parsed.data;
  return typeof error === "string" ? new Agent37Error(status, error, error) : new Agent37Error(status, error.code, error.message ?? error.code);
}

const gone = (err: unknown): boolean => err instanceof Agent37Error && err.status === 404;
/** A template Agent37 does not have is null; any other failure is thrown. */
const absent = (err: unknown): null => {
  if (gone(err)) return null;
  throw err;
};

/** The calls one key makes. The control plane takes the key as a bearer token; commands take it in X-Agent37-Key. */
function client(apiKey: string) {
  /** One request, sent again while Agent37 answers with a retryable code. `retry` false sends it once whatever the answer. */
  async function call<T = void>(
    method: string,
    url: string,
    { auth = "bearer", body, schema, retry = true }: { auth?: "bearer" | "key"; body?: unknown; schema?: z.ZodType<T>; retry?: boolean } = {},
  ): Promise<T> {
    const headers = {
      ...(auth === "bearer" ? { authorization: `Bearer ${apiKey}` } : { "x-agent37-key": apiKey }),
      ...(body !== undefined && { "content-type": "application/json" }),
    };
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(url, {
        method,
        headers,
        ...(body !== undefined && { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(TIMING.call),
      });
      const text = await res.text();
      if (res.ok) return (schema ? schema.parse(text ? JSON.parse(text) : {}) : undefined) as T;
      const error = errorOf(res.status, text);
      if (!retry || attempt >= settings.retries || !RetryableCode.safeParse(error.code).success) throw error;
      const after = Number(res.headers.get("retry-after"));
      await new Promise((resolve) => setTimeout(resolve, after > 0 ? after * 1000 : TIMING.retry * (attempt + 1)));
    }
  }
  const api = (path: string) => `${settings.api}${path}`;
  const instance = (id: string) => api(`/instances/${encodeURIComponent(id)}`);
  return {
    create: (body: { template: string; metadata?: Record<string, string>; resources?: { cpu: number; memory: number } }) =>
      call("POST", api("/instances"), { body: { ...body, type: settings.type, region: settings.region }, schema: Instance }),
    get: (id: string) => call("GET", instance(id), { schema: Instance }),
    list: async () => (await call("GET", api("/instances"), { schema: z.object({ data: z.array(Instance) }) })).data,
    /** The listing's envelope alone. A key check uses this: one instance in a status this file does not know must not refuse a key. */
    probe: () => call("GET", api("/instances"), { schema: z.object({ data: z.array(z.unknown()) }) }),
    delete: (id: string) => call("DELETE", instance(id)),
    /** Sleeps the instance: its memory is kept, and a command or a start wakes it. */
    sleep: (id: string) => call("POST", `${instance(id)}/sleep`),
    /** Starts or wakes the instance. Agent37 may answer before it is running, so the caller waits on its status. */
    start: (id: string) => call("POST", `${instance(id)}/start`),
    /** A command runs to completion. `name` makes a resend idempotent for five minutes, so a retry runs the command once. */
    exec: (id: string, command: string, user?: "root") =>
      call("POST", `${settings.exec}/instances/${encodeURIComponent(id)}/exec`, {
        auth: "key",
        body: { command, name: crypto.randomUUID(), ...(user && { user }) },
        schema: ExecResult,
      }),
    publishPort: (id: string, port: number) => call("POST", `${instance(id)}/public-ports`, { body: { port }, schema: PublicPort }),
    /** Saves the instance's filesystem as a template. It is not sent again: a save that did happen would be refused. */
    snapshot: (id: string, name: string) => call("POST", `${instance(id)}/snapshot`, { body: { name, mode: "filesystem" }, schema: Template, retry: false }),
    /** The template, or null when Agent37 has none of that name. */
    template: (name: string) => call("GET", api(`/templates/${encodeURIComponent(name)}`), { schema: Template }).catch(absent),
  };
}

/** Runs a command to completion in an instance and returns its stdout. A non-zero exit is an error, and so is output Agent37 cut short. */
async function runCommand(apiKey: string, id: string, command: string, user?: "root"): Promise<string> {
  const { exit_code, stdout, stderr, truncated } = await client(apiKey).exec(id, command, user);
  if (exit_code !== 0) throw new Error(`exit ${exit_code}: ${stderr}`);
  // A cut output would read as a whole one, so it is an error rather than a short log.
  if (truncated) throw new Error(`Agent37 cut the output of a command in instance ${id}`);
  return stdout;
}

/** Deletes an instance. One already gone counts as deleted. */
async function destroyInstance(apiKey: string, id: string): Promise<void> {
  await client(apiKey).delete(id).catch((err: unknown) => {
    if (!gone(err)) throw err;
  });
}

/** Builds the template `name`: the recipe's steps run as root in a builder instance, which is saved and then deleted, saved or not. */
async function buildTemplate(apiKey: string, name: string, steps: string[], log: (line: string) => void): Promise<void> {
  const api = client(apiKey);
  const builder = await api.create({ template: settings.template });
  try {
    for (const step of steps) {
      log(`$ ${step}`);
      await runCommand(apiKey, builder.id, step, "root");
    }
    await api.snapshot(builder.id, name);
    await waitFor(`the Agent37 template ${name}`, async () => {
      const template = await api.template(name);
      if (template?.status === "failed") throw new Error(`the Agent37 template ${name} failed`);
      return template?.status === "ready" ? true : undefined;
    }, { timeoutMs: TIMING.build, pollMs: TIMING.buildPoll });
  } finally {
    await destroyInstance(apiKey, builder.id);
  }
}

const RECIPE = parseRecipe(DOCKERFILE);
/** One build per template name in this isolate: two creates at once share one build. */
const BUILDS = memoryBuildLock();

/** The agentbase template's name, built on the account first when it does not exist yet. */
async function agentbaseImage(apiKey: string): Promise<string> {
  const api = client(apiKey);
  await ensureImage(
    {
      hasImage: async (name) => (await api.template(name))?.status === "ready",
      buildImage: (name, steps, log) => buildTemplate(apiKey, name, steps, log),
    },
    RECIPE,
    { lock: BUILDS, timeoutMs: TIMING.build, pollMs: TIMING.buildPoll, log: console.log, progress: () => {} },
  );
  return RECIPE.image;
}

/** The driver the Worker calls for an Agent37 machine. Each call takes the key the Worker opened from the vault. */
export const agent37: SandboxDriver = {
  supervisor: "process",
  timeout: { min: 1, max: null },
  sizes: SANDBOX_SIZES.agent37,
  async check(apiKey): Promise<CheckOutcome> {
    try {
      await client(apiKey).probe();
      return "ok";
    } catch (err) {
      return err instanceof Agent37Error && (err.status === 401 || err.status === 403) ? "refused" : "unavailable";
    }
  },
  async create(apiKey, { image, size, metadata }) {
    const template = image ?? (await agentbaseImage(apiKey));
    // Agent37 takes memory in GB, the machine's unit. With no size the template's own shape applies.
    const resources = size.cpu !== null && size.memory_gib !== null ? { cpu: size.cpu, memory: size.memory_gib } : undefined;
    return (await client(apiKey).create({ template, metadata, ...(resources && { resources }) })).id;
  },
  async pause(apiKey, id) {
    await client(apiKey).sleep(id);
  },
  async resume(apiKey, id) {
    const api = client(apiKey);
    const { status } = await api.get(id);
    if (status === "running") return;
    if (LISTED[status] === undefined) throw new Agent37Error(404, "not_found", `instance ${id} is ${status}`);
    await api.start(id);
    await waitFor(`Agent37 instance ${id} to run`, async () => {
      const current = (await api.get(id)).status;
      if (LISTED[current] === undefined) throw new Error(`Agent37 instance ${id} is ${current}`);
      return current === "running" ? true : undefined;
    }, { timeoutMs: TIMING.run, pollMs: TIMING.poll });
  },
  destroy: destroyInstance,
  async list(apiKey) {
    return (await client(apiKey).list()).flatMap((instance) => {
      const state = LISTED[instance.status];
      if (state === undefined) return [];
      // Agent37 stores metadata as given; only its text values can be tags.
      const metadata = Object.fromEntries(Object.entries(instance.metadata ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
      return [{ id: instance.id, state, metadata }];
    });
  },
  run: (apiKey, id, command) => runCommand(apiKey, id, command),
  async start(apiKey, id, command) {
    return parsePid(await runCommand(apiKey, id, backgroundCommand(command)));
  },
  async publishPort(apiKey, id, port) {
    // Public, as the other providers publish a port: the port's own protocol is what checks a caller.
    const api = client(apiKey);
    try {
      return (await api.publishPort(id, port)).url;
    } catch (err) {
      // A port published before is refused (409 public_port_exists); the instance's own list has its address.
      if (!(err instanceof Agent37Error && err.code === "public_port_exists")) throw err;
      const known = (await api.get(id)).public_ports?.find((p) => p.port === port)?.url;
      if (!known) throw err;
      return known;
    }
  },
  isGone: gone,
};
