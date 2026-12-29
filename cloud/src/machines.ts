// Machines (P2.4). A machine is a named record in the User object; its sandbox is created on first use (resume), not when the machine is
// made. The Worker makes the provider calls with the key it opens from the vault, and writes the result back to the object. Each handler
// answers with a value the contract names (src/contract/machines.ts); the route layer sends it parsed against that shape (routes.ts).
import { z } from "zod";
import { HttpError, quotaExceeded } from "./http";
import { principalOf, userObject, type RouteContext, type UserStub } from "./access";
import { CLOUD_PROVIDERS, type ProviderName } from "./drivers";
import type { SandboxDriver } from "./e2b";
import { DEFAULT_CONNECTION_NAME, PROVIDER_NAMES } from "./providers";
import { keyringOf, loadSettings } from "./settings";
import { openColumn } from "./vault";
import type { Env } from "./env";
import { MACHINE_TAG } from "./sdk-common";
import { PermissionMode } from "../../src/agent/approvals.ts";
import { REVIVE_LOOPS_SCRIPT } from "../../src/ades/core.ts";
import { DEFAULT_AGENT, agentNamed } from "./agents";
import type { Machine as MachineView } from "../../src/contract/machines.ts";
import { adeWorkOf } from "./ade-work";
import type { MachineCreate } from "../../src/contract/machines.ts";
import { sizeIssue, type Sizes } from "../../src/sandbox/sizes.ts";

/** The tag a sandbox carries so a listing can find the machine it belongs to, as the local driver does. */
export { MACHINE_TAG };
const DEFAULT_TIMEOUT_MINUTES = 30;

export const MACHINE_STATE = z.enum(["running", "paused", "destroyed"]);
export type MachineState = z.infer<typeof MACHINE_STATE>;

/** A machine row as the User object holds it. state is null until the sandbox exists. */
export const machineRow = z.object({
  id: z.string(),
  name: z.string(),
  provider: PROVIDER_NAMES,
  connection: z.string().nullable(),
  image: z.string().nullable(),
  /** The machine's size: cpu and memory_gib are set together, or both null for the provider's own size (sizes in src/sandbox/sizes.ts). */
  cpu: z.number().int().nullable(),
  memory_gib: z.number().int().nullable(),
  timeout_minutes: z.number().int(),
  state: MACHINE_STATE.nullable(),
  provider_sandbox_id: z.string().nullable(),
  created_at: z.string(),
  /** The JSON list of the service ADEs this machine is paired with (src/storage/store.ts paired_ades). */
  paired_ades: z.string().nullable(),
});
export type MachineRow = z.infer<typeof machineRow>;
export type NewMachine = Pick<MachineRow, "id" | "name" | "provider" | "connection" | "image" | "cpu" | "memory_gib" | "timeout_minutes">;

/** The service ADEs a machine is paired with, from its stored JSON list. */
export const pairedAdesOf = (raw: string | null): string[] => z.array(z.string()).parse(JSON.parse(raw ?? "[]"));

/**
 * A machine as the contract shows it. The sandbox id and the image stay inside the Worker. Its cpu and memory are the ones it was made with,
 * or null where the provider sets the size. Its paired ADEs and their install or pairing work come from the row and the ADE work map (ade-work.ts).
 */
export function machineView(row: MachineRow): MachineView {
  return {
    id: row.id,
    name: row.name,
    provider: row.provider,
    cpu: row.cpu,
    memory_gib: row.memory_gib,
    timeout_minutes: row.timeout_minutes,
    state: row.state === "running" ? "running" : "paused",
    kind: "sandbox",
    paired_ades: pairedAdesOf(row.paired_ades),
    ade_work: adeWorkOf(row.id),
  };
}

/** An agent session as the User object stores it. Its turns are in turns.ts. policy is what it may do without asking (approvals.ts). */
export const sessionRow = z.object({
  id: z.string(),
  machine_id: z.string(),
  agent: z.string(),
  /** The repo URL the session's workspace is a worktree of, or null for an empty directory. Set when the session starts (RepoUrl). */
  repo: z.string().nullable(),
  model: z.string().nullable(),
  policy: PermissionMode,
  ended_at: z.string().nullable(),
  created_at: z.string(),
});
export type SessionRow = z.infer<typeof sessionRow>;

/** A session as the API shows it. The machine it runs on is in its path, so it is left out. */
export const sessionView = sessionRow.omit({ machine_id: true });
export type SessionView = z.infer<typeof sessionView>;

/** Runs one provider call. A sandbox the provider no longer has is a 409; any other failure is a 502 and the machine is unchanged. */
export async function providerCall<T>(driver: SandboxDriver, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    if (driver.isGone(err)) throw new HttpError(409, "the sandbox is gone at the provider");
    throw new HttpError(502, "the sandbox provider did not answer; nothing was changed");
  }
}

/** The opened key of a provider connection, or null when none is saved. Only the Worker opens it. */
export async function apiKeyOf(env: Env, user: UserStub, userId: string, provider: ProviderName, connection: string | null): Promise<string | null> {
  const sealed = await user.providerSecret(userId, provider, connection ?? DEFAULT_CONNECTION_NAME);
  return sealed ? openColumn(keyringOf(env), sealed.sealed, sealed.key_id) : null;
}

export async function requireKey(env: Env, user: UserStub, userId: string, row: MachineRow): Promise<string> {
  const key = await apiKeyOf(env, user, userId, row.provider, row.connection);
  if (key === null) throw new HttpError(409, `no ${row.provider} key is saved for this machine; add one with POST /providers`);
  return key;
}

/** The machine a route names, for this caller, by its name. Another user's machine is not found here: the User object is the tenancy boundary. */
export async function machineOf(ctx: RouteContext, name: string): Promise<{ user: UserStub; userId: string; row: MachineRow }> {
  const userId = principalOf(ctx).user_id;
  const user = userObject(ctx.env, userId);
  const row = await user.machineNamed(userId, name);
  if (!row) throw new HttpError(404, "not found");
  return { user, userId, row };
}

/**
 * Resumes a paused sandbox. A provider whose stop drops processes (dropsProcesses) has its service loops started again here, so a paired
 * ADE answers after the resume, as the desktop does (src/sandbox/adapter.ts).
 */
export async function resumeSandbox(driver: SandboxDriver, apiKey: string, sandboxId: string, timeoutMinutes: number): Promise<void> {
  await providerCall(driver, () => driver.resume(apiKey, sandboxId, timeoutMinutes));
  if (driver.dropsProcesses) await providerCall(driver, () => driver.run(apiKey, sandboxId, REVIVE_LOOPS_SCRIPT, timeoutMinutes));
}

/**
 * Creates the sandbox when the machine has none, and resumes it when paused. Returns the machine as it now is.
 * A running machine is returned as it is.
 */
export async function ensureRunning(env: Env, user: UserStub, userId: string, row: MachineRow): Promise<MachineRow> {
  if (row.state === "running") return row;
  const limit = loadSettings(env).QUOTA_LIVE_SANDBOXES;
  if (!(await user.canStartSandbox(userId, row.id, limit))) throw quotaExceeded("live_sandboxes", limit);
  const driver = CLOUD_PROVIDERS[row.provider];
  const apiKey = await requireKey(env, user, userId, row);
  if (row.provider_sandbox_id === null) {
    const sandboxId = await providerCall(driver, () =>
      driver.create(apiKey, {
        image: row.image ?? undefined,
        size: { cpu: row.cpu, memory_gib: row.memory_gib },
        timeoutMinutes: row.timeout_minutes,
        metadata: { [MACHINE_TAG]: row.id },
      }),
    );
    await user.updateMachine(userId, row.id, "running", sandboxId);
    return { ...row, state: "running", provider_sandbox_id: sandboxId };
  }
  await resumeSandbox(driver, apiKey, row.provider_sandbox_id!, row.timeout_minutes);
  await user.updateMachine(userId, row.id, "running");
  return { ...row, state: "running" };
}

/**
 * A cold User object reads each sandbox's state from its provider once. Machines the provider no longer lists are destroyed.
 * A failed read still answers with the stored state, and gives the claim back so the next request reads again.
 * A machine whose connection has no key is skipped, since nothing can be read for it.
 */
async function readProviderOnce(env: Env, user: UserStub, userId: string): Promise<void> {
  if (!(await user.claimProviderRead())) return;
  try {
    const groups = new Map<string, MachineRow[]>();
    for (const row of await user.listMachines(userId)) {
      if (row.provider_sandbox_id === null) continue;
      const key = `${row.provider}/${row.connection ?? DEFAULT_CONNECTION_NAME}`;
      groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    for (const machines of groups.values()) {
      const [first] = machines;
      const apiKey = await apiKeyOf(env, user, userId, first.provider, first.connection);
      if (apiKey === null) continue;
      const driver = CLOUD_PROVIDERS[first.provider];
      const listed = new Map((await providerCall(driver, () => driver.list(apiKey))).map((sandbox) => [sandbox.id, sandbox.state]));
      for (const row of machines) {
        const state = listed.get(row.provider_sandbox_id!) ?? "destroyed";
        if (state !== row.state) await user.updateMachine(userId, row.id, state);
      }
    }
  } catch {
    await user.releaseProviderRead();
  }
}

/** GET /machines: each machine, after its state is read from the provider once. */
export async function listMachines(_input: unknown, ctx: RouteContext): Promise<MachineView[]> {
  const userId = principalOf(ctx).user_id;
  const user = userObject(ctx.env, userId);
  await readProviderOnce(ctx.env, user, userId);
  return (await user.listMachines(userId)).map(machineView);
}

/** GET /machines/:id, by name. */
export async function getMachine({ params }: { params: { id: string } }, ctx: RouteContext): Promise<MachineView> {
  const userId = principalOf(ctx).user_id;
  const user = userObject(ctx.env, userId);
  await readProviderOnce(ctx.env, user, userId);
  const row = await user.machineNamed(userId, params.id);
  if (!row) throw new HttpError(404, "not found");
  return machineView(row);
}

/**
 * POST /machines. A machine's size is one the provider allows (src/sandbox/sizes.ts): a provider that fixes its size refuses cpu and
 * memory_gib (400), and the others check the pair or ranges. The idle timeout is checked against the provider's range. A name already in
 * use is a 409; a quota reached is a 429.
 */
export async function createMachine({ body }: { body: MachineCreate }, ctx: RouteContext): Promise<MachineView> {
  const userId = principalOf(ctx).user_id;
  const providerName = PROVIDER_NAMES.safeParse(body.provider);
  if (!providerName.success) throw new HttpError(400, "invalid request: provider");
  const driver = CLOUD_PROVIDERS[providerName.data];
  const size = { cpu: body.cpu ?? null, memory_gib: body.memory_gib ?? null };
  if ("fixed" in driver.sizes) {
    if (body.cpu !== undefined || body.memory_gib !== undefined) {
      throw new HttpError(400, `${providerName.data} sets its machine's size itself: remove cpu and memory_gib`);
    }
  } else {
    const issue = sizeIssue(driver.sizes, size);
    if (issue) throw new HttpError(400, `invalid request: ${providerName.data}: ${issue.message}`);
  }
  const timeout = body.timeout_minutes ?? DEFAULT_TIMEOUT_MINUTES;
  const { min, max } = driver.timeout;
  if (timeout < min || (max !== null && timeout > max)) {
    throw new HttpError(400, `invalid request: timeout_minutes must be at least ${min}${max === null ? "" : ` and at most ${max}`} minutes`);
  }
  const limit = loadSettings(ctx.env).QUOTA_MACHINES;
  const result = await userObject(ctx.env, userId).insertMachine(
    userId,
    {
      id: crypto.randomUUID(),
      name: body.name,
      provider: providerName.data,
      connection: body.connection ?? DEFAULT_CONNECTION_NAME,
      image: body.image ?? null,
      cpu: size.cpu,
      memory_gib: size.memory_gib,
      timeout_minutes: timeout,
    },
    limit,
  );
  if (result === "quota") throw quotaExceeded("machines", limit);
  if (result === "taken") throw new HttpError(409, "a machine with this name already exists");
  return machineView(result);
}

/** POST /machines/:id/pause: pauses the sandbox and keeps its memory. A machine with no sandbox, or one already paused, is left as it is. */
export async function pauseMachine({ params }: { params: { id: string } }, ctx: RouteContext): Promise<MachineView> {
  const { user, userId, row } = await machineOf(ctx, params.id);
  if (row.provider_sandbox_id === null || row.state === "paused") return machineView(row);
  const driver = CLOUD_PROVIDERS[row.provider];
  const apiKey = await requireKey(ctx.env, user, userId, row);
  await providerCall(driver, () => driver.pause(apiKey, row.provider_sandbox_id!));
  await user.updateMachine(userId, row.id, "paused");
  return machineView({ ...row, state: "paused" });
}

/** POST /machines/:id/resume: starts the sandbox, creating it first when the machine has none. */
export async function resumeMachine({ params }: { params: { id: string } }, ctx: RouteContext): Promise<MachineView> {
  const { user, userId, row } = await machineOf(ctx, params.id);
  return machineView(await ensureRunning(ctx.env, user, userId, row));
}

/** DELETE /machines/:id: destroys the sandbox first. If that fails the machine stays, so no sandbox is left without its record. */
export async function deleteMachine({ params }: { params: { id: string } }, ctx: RouteContext): Promise<null> {
  const { user, userId, row } = await machineOf(ctx, params.id);
  if (row.provider_sandbox_id !== null) {
    const apiKey = await requireKey(ctx.env, user, userId, row);
    await providerCall(CLOUD_PROVIDERS[row.provider], () => CLOUD_PROVIDERS[row.provider].destroy(apiKey, row.provider_sandbox_id!));
  }
  await user.updateMachine(userId, row.id, "destroyed");
  return null;
}

/** GET /sandbox-providers: the sandbox providers this Worker runs, with the sizes each has. A key is saved per provider (providers.ts). */
export async function listSandboxProviders(): Promise<{ name: ProviderName; sizes: Sizes }[]> {
  return (Object.entries(CLOUD_PROVIDERS) as [ProviderName, SandboxDriver][]).map(([name, driver]) => ({ name, sizes: driver.sizes }));
}


/**
 * POST /machines/:id/check: the machine after the check, and each cause that would stop an agent session starting: the sandbox not answering,
 * or no login saved for the agent (?agent=, the default agent otherwise). The sandbox is started first, as a session would start it.
 */
export async function checkMachine(ctx: RouteContext): Promise<Response> {
  const { user, userId, row } = await machineOf(ctx, ctx.params.id);
  const running = await ensureRunning(ctx.env, user, userId, row);
  const apiKey = await requireKey(ctx.env, user, userId, running);
  const driver = CLOUD_PROVIDERS[running.provider];
  const findings: { cause: string; detail: string; agent?: string }[] = [];
  try {
    const stdout = await providerCall(driver, () => driver.run(apiKey, running.provider_sandbox_id!, "echo ok", running.timeout_minutes));
    if (stdout.trim() !== "ok") findings.push({ cause: "sandbox", detail: "the sandbox did not answer" });
  } catch {
    findings.push({ cause: "sandbox", detail: "the sandbox did not answer" });
  }
  const name = new URL(ctx.request.url).searchParams.get("agent") ?? DEFAULT_AGENT;
  const agent = agentNamed(name);
  if (agent && !(await user.subscriptionSealed(userId, agent.provider))) {
    findings.push({ cause: "login", detail: `no ${agent.label} login is saved`, agent: agent.name });
  }
  return Response.json({ machine: { name: running.name, kind: "sandbox", state: running.state ?? "running" }, findings });
}

/** GET /machines/:id/sessions: the agent sessions on the machine, newest first. */
export async function listSessions(ctx: RouteContext): Promise<Response> {
  const { user, userId, row } = await machineOf(ctx, ctx.params.id);
  return Response.json(await user.sessions(userId, row.id));
}
