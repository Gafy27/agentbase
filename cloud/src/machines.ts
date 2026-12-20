// Machines (P2.4). A machine is a named record in the User object; its sandbox is created on first use (check, resume), not when the
// machine is made. The Worker makes the provider calls with the key it opens from the vault, and writes the result back to the object.
import { z } from "zod";
import { HttpError, jsonBody } from "./http";
import { principalOf, userObject, type RouteContext, type UserStub } from "./access";
import { e2b, E2B_TIMEOUT_MINUTES, type SandboxDriver } from "./e2b";
import { CONNECTION_NAME, DEFAULT_CONNECTION_NAME, PROVIDER_NAMES, keyringOf, type ProviderName } from "./providers";
import { log } from "./log";
import { openColumn } from "./vault";
import { loadSettings, type Settings } from "./settings";
import type { Env } from "./env";
import type { User } from "./user";

/** The tag a sandbox carries so a listing can find the machine it belongs to, as the local driver does. */
export const MACHINE_TAG = "agentbase_machine";
const DEFAULT_TIMEOUT_MINUTES = 30;

/** Every provider's driver. A provider added to PROVIDER_NAMES fails the type check here until it has one. */
export const DRIVERS: Record<ProviderName, SandboxDriver> = { e2b };

/** The User object as a route holds it (its stub), or as its own alarm holds it (the object). The same calls work on both. */
export type UserHandle = UserStub | User;

export const MACHINE_STATE = z.enum(["running", "paused", "destroyed"]);
export type MachineState = z.infer<typeof MACHINE_STATE>;

/** A machine row as the User object holds it. state is null until the sandbox exists. */
export const machineRow = z.object({
  id: z.string(),
  name: z.string(),
  provider: PROVIDER_NAMES,
  connection: z.string().nullable(),
  image: z.string().nullable(),
  timeout_minutes: z.number().int(),
  state: MACHINE_STATE.nullable(),
  provider_sandbox_id: z.string().nullable(),
  created_at: z.string(),
});
export type MachineRow = z.infer<typeof machineRow>;
export type NewMachine = Pick<MachineRow, "id" | "name" | "provider" | "connection" | "image" | "timeout_minutes">;

/** A machine as the API shows it. The sandbox id stays inside the Worker. */
export const machineView = machineRow.omit({ connection: true, image: true, provider_sandbox_id: true });

export const machineCreate = z.looseObject({
  name: CONNECTION_NAME,
  provider: PROVIDER_NAMES.default("e2b"),
  connection: CONNECTION_NAME.default(DEFAULT_CONNECTION_NAME),
  image: z.string().trim().min(1).max(200).optional(),
  timeout_minutes: E2B_TIMEOUT_MINUTES.default(DEFAULT_TIMEOUT_MINUTES),
});

/**
 * An agent session as the User object stores it. Its turns are in turns.ts. policy is "all": a headless turn runs without asking,
 * since approvals arrive in phase 5 (PHASE4_P4.3, rule 2).
 */
export const sessionRow = z.object({
  id: z.string(),
  machine_id: z.string(),
  agent: z.string(),
  model: z.string().nullable(),
  policy: z.string(),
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
    log("warn", "sandbox provider call failed", { error: err instanceof Error ? err.name : "unknown" });
    throw new HttpError(502, "the sandbox provider did not answer; nothing was changed");
  }
}

/** The opened key of a provider connection, or null when none is saved. Only the Worker opens it. */
export async function apiKeyOf(env: Env, user: UserHandle, userId: string, provider: ProviderName, connection: string | null): Promise<string | null> {
  const sealed = await user.providerSecret(userId, provider, connection ?? DEFAULT_CONNECTION_NAME);
  return sealed ? openColumn(keyringOf(env), sealed.sealed, sealed.key_id) : null;
}

export async function requireKey(env: Env, user: UserHandle, userId: string, row: MachineRow): Promise<string> {
  const key = await apiKeyOf(env, user, userId, row.provider, row.connection);
  if (key === null) throw new HttpError(409, `no ${row.provider} key is saved for this machine; add one with POST /providers`);
  return key;
}

/** The machine a route names, for this caller. Another user's machine is not found here: the User object is the tenancy boundary. */
export async function machineOf(ctx: RouteContext): Promise<{ user: UserStub; userId: string; row: MachineRow }> {
  const userId = principalOf(ctx).user_id;
  const user = userObject(ctx.env, userId);
  const row = await user.machine(userId, ctx.params.id);
  if (!row) throw new HttpError(404, "not found");
  return { user, userId, row };
}

/** When the idle check runs next: one check interval from `now` (idle.ts). */
export const nextIdleCheck = (settings: Settings, now: Date): string => new Date(now.getTime() + settings.IDLE_CHECK_SECONDS * 1000).toISOString();

/**
 * Creates the sandbox when the machine has none, and resumes it when paused. Returns the machine as it now is. Every server call that
 * needs the sandbox comes through here, so it also records the use (the idle check counts from it) and makes sure the idle check is
 * scheduled while the machine has a sandbox (P4.2).
 */
export async function ensureRunning(env: Env, user: UserHandle, userId: string, row: MachineRow): Promise<MachineRow> {
  const running = row.state === "running" ? row : await startSandbox(env, user, userId, row);
  const now = new Date();
  await user.markUsed(userId, row.id, now.toISOString());
  await user.ensureIdlePass(nextIdleCheck(loadSettings(env), now));
  return running;
}

async function startSandbox(env: Env, user: UserHandle, userId: string, row: MachineRow): Promise<MachineRow> {
  const driver = DRIVERS[row.provider];
  const apiKey = await requireKey(env, user, userId, row);
  if (row.provider_sandbox_id === null) {
    const sandboxId = await providerCall(driver, () =>
      driver.create(apiKey, { image: row.image ?? undefined, timeoutMinutes: row.timeout_minutes, metadata: { [MACHINE_TAG]: row.id } }),
    );
    await user.updateMachine(userId, row.id, "running", sandboxId);
    return { ...row, state: "running", provider_sandbox_id: sandboxId };
  }
  await providerCall(driver, () => driver.resume(apiKey, row.provider_sandbox_id!, row.timeout_minutes));
  await user.updateMachine(userId, row.id, "running");
  return { ...row, state: "running" };
}

/**
 * Lists each given machine's sandbox at its provider and stores the state the provider reports: a sandbox it does not list is destroyed.
 * Returns the state each machine now has. A machine whose connection has no key keeps its stored state. Throws when a provider does not
 * list, so the caller decides what a failed read means.
 */
export async function syncSandboxStates(env: Env, user: UserHandle, userId: string, rows: MachineRow[]): Promise<Map<string, MachineState>> {
  const states = new Map<string, MachineState>();
  const groups = new Map<string, MachineRow[]>();
  for (const row of rows) {
    const key = `${row.provider}/${row.connection ?? DEFAULT_CONNECTION_NAME}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  for (const machines of groups.values()) {
    const [first] = machines;
    const apiKey = await apiKeyOf(env, user, userId, first.provider, first.connection);
    if (apiKey === null) {
      for (const row of machines) states.set(row.id, row.state ?? "destroyed");
      continue;
    }
    const driver = DRIVERS[first.provider];
    const listed = new Map((await providerCall(driver, () => driver.list(apiKey))).map((sandbox) => [sandbox.id, sandbox.state]));
    for (const row of machines) {
      const state: MachineState = listed.get(row.provider_sandbox_id!) ?? "destroyed";
      if (state !== row.state) await user.updateMachine(userId, row.id, state);
      states.set(row.id, state);
    }
  }
  return states;
}

/** Pauses a machine's sandbox and records it paused. The route and the idle check both pause through here. */
export async function pauseSandbox(env: Env, user: UserHandle, userId: string, row: MachineRow): Promise<void> {
  const driver = DRIVERS[row.provider];
  const apiKey = await requireKey(env, user, userId, row);
  await providerCall(driver, () => driver.pause(apiKey, row.provider_sandbox_id!));
  await user.updateMachine(userId, row.id, "paused");
}

/**
 * A cold User object reads each sandbox's state from its provider once. Machines the provider no longer lists are destroyed.
 * A failed read still answers with the stored state, and gives the claim back so the next request reads again. A machine that
 * the provider reports running gets the idle check scheduled, since nothing else would pause it.
 */
async function readProviderOnce(env: Env, user: UserStub, userId: string): Promise<void> {
  if (!(await user.claimProviderRead())) return;
  try {
    const rows = (await user.listMachines(userId)).filter((row) => row.provider_sandbox_id !== null);
    const states = await syncSandboxStates(env, user, userId, rows);
    if ([...states.values()].includes("running")) await user.ensureIdlePass(nextIdleCheck(loadSettings(env), new Date()));
  } catch {
    await user.releaseProviderRead();
  }
}

export async function listMachines(ctx: RouteContext): Promise<Response> {
  const userId = principalOf(ctx).user_id;
  const user = userObject(ctx.env, userId);
  await readProviderOnce(ctx.env, user, userId);
  return Response.json((await user.listMachines(userId)).map((row) => machineView.parse(row)));
}

export async function getMachine(ctx: RouteContext): Promise<Response> {
  const userId = principalOf(ctx).user_id;
  const user = userObject(ctx.env, userId);
  await readProviderOnce(ctx.env, user, userId);
  const row = await user.machine(userId, ctx.params.id);
  if (!row) throw new HttpError(404, "not found");
  return Response.json(machineView.parse(row));
}

export async function createMachine(ctx: RouteContext): Promise<Response> {
  const userId = principalOf(ctx).user_id;
  const body = await jsonBody(ctx.request, machineCreate);
  const row = await userObject(ctx.env, userId).insertMachine(userId, {
    id: crypto.randomUUID(),
    name: body.name,
    provider: body.provider,
    connection: body.connection,
    image: body.image ?? null,
    timeout_minutes: body.timeout_minutes,
  });
  if (!row) throw new HttpError(409, "a machine with this name already exists");
  return Response.json(machineView.parse(row), { status: 201 });
}

/** Pauses the sandbox and keeps its memory. A machine with no sandbox, or one already paused, is left as it is. */
export async function pauseMachine(ctx: RouteContext): Promise<Response> {
  const { user, userId, row } = await machineOf(ctx);
  if (row.provider_sandbox_id === null || row.state === "paused") return Response.json(machineView.parse(row));
  await pauseSandbox(ctx.env, user, userId, row);
  return Response.json(machineView.parse({ ...row, state: "paused" }));
}

export async function resumeMachine(ctx: RouteContext): Promise<Response> {
  const { user, userId, row } = await machineOf(ctx);
  return Response.json(machineView.parse(await ensureRunning(ctx.env, user, userId, row)));
}

/** Starts the sandbox if none runs, then runs `echo ok` in it. ok is false when the sandbox answers anything else. */
export async function checkMachine(ctx: RouteContext): Promise<Response> {
  const { user, userId, row } = await machineOf(ctx);
  const running = await ensureRunning(ctx.env, user, userId, row);
  const apiKey = await requireKey(ctx.env, user, userId, running);
  const driver = DRIVERS[running.provider];
  const stdout = await providerCall(driver, () => driver.run(apiKey, running.provider_sandbox_id!, "echo ok", running.timeout_minutes));
  return Response.json({ ...machineView.parse(running), ok: stdout.trim() === "ok" });
}

/** Destroys the sandbox first. If that fails the machine stays, so no sandbox is left without its record. */
export async function deleteMachine(ctx: RouteContext): Promise<Response> {
  const { user, userId, row } = await machineOf(ctx);
  if (row.provider_sandbox_id !== null) {
    const apiKey = await requireKey(ctx.env, user, userId, row);
    await providerCall(DRIVERS[row.provider], () => DRIVERS[row.provider].destroy(apiKey, row.provider_sandbox_id!));
  }
  await user.updateMachine(userId, row.id, "destroyed");
  return Response.json({ deleted: true, id: row.id });
}

export async function listSessions(ctx: RouteContext): Promise<Response> {
  const { user, userId, row } = await machineOf(ctx);
  return Response.json(await user.sessions(userId, row.id));
}

/** The sandbox providers this Worker offers, with the idle timeout each accepts. */
export async function listSandboxProviders(): Promise<Response> {
  return Response.json(Object.entries(DRIVERS).map(([name, driver]) => ({ name, timeout_minutes: driver.timeout })));
}

