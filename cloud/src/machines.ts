// Machines (P2.4). A machine is a named record in the User object; its sandbox is created on first use (check, resume), not when the
// machine is made. The Worker makes the provider calls with the key it opens from the vault, and writes the result back to the object.
import { z } from "zod";
import { HttpError, jsonBody, quotaExceeded } from "./http";
import { principalOf, userObject, type RouteContext, type UserStub } from "./access";
import { CLOUD_PROVIDERS, DEFAULT_PROVIDER, type ProviderName } from "./drivers";
import type { SandboxDriver } from "./e2b";
import { CONNECTION_NAME, DEFAULT_CONNECTION_NAME, PROVIDER_NAMES } from "./providers";
import { keyringOf, loadSettings } from "./settings";
import { openColumn } from "./vault";
import type { Env } from "./env";
import { PermissionMode } from "../../src/agent/approvals.ts";

/** The tag a sandbox carries so a listing can find the machine it belongs to, as the local driver does. */
export const MACHINE_TAG = "agentbase_machine";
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
  timeout_minutes: z.number().int(),
  state: MACHINE_STATE.nullable(),
  provider_sandbox_id: z.string().nullable(),
  created_at: z.string(),
});
export type MachineRow = z.infer<typeof machineRow>;
export type NewMachine = Pick<MachineRow, "id" | "name" | "provider" | "connection" | "image" | "timeout_minutes">;

/** A machine as the API shows it. The sandbox id stays inside the Worker. */
export const machineView = machineRow.omit({ connection: true, image: true, provider_sandbox_id: true });

export const machineCreate = z
  .looseObject({
    name: CONNECTION_NAME,
    provider: PROVIDER_NAMES.default(DEFAULT_PROVIDER),
    connection: CONNECTION_NAME.default(DEFAULT_CONNECTION_NAME),
    image: z.string().trim().min(1).max(200).optional(),
    timeout_minutes: z.number().int().default(DEFAULT_TIMEOUT_MINUTES),
  })
  .superRefine((body, ctx) => {
    // The idle timeout is the provider's to limit: each one's range is in its driver (drivers.ts).
    const { min, max } = CLOUD_PROVIDERS[body.provider].timeout;
    if (body.timeout_minutes < min || body.timeout_minutes > max) {
      ctx.addIssue({ code: "custom", path: ["timeout_minutes"], message: `must be from ${min} to ${max} minutes` });
    }
  });

/** An agent session as the User object stores it. Its turns are in turns.ts. policy is what it may do without asking (approvals.ts). */
export const sessionRow = z.object({
  id: z.string(),
  machine_id: z.string(),
  agent: z.string(),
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

/** The machine a route names, for this caller. Another user's machine is not found here: the User object is the tenancy boundary. */
export async function machineOf(ctx: RouteContext): Promise<{ user: UserStub; userId: string; row: MachineRow }> {
  const userId = principalOf(ctx).user_id;
  const user = userObject(ctx.env, userId);
  const row = await user.machine(userId, ctx.params.id);
  if (!row) throw new HttpError(404, "not found");
  return { user, userId, row };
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
  const limit = loadSettings(ctx.env).QUOTA_MACHINES;
  const result = await userObject(ctx.env, userId).insertMachine(
    userId,
    {
      id: crypto.randomUUID(),
      name: body.name,
      provider: body.provider,
      connection: body.connection,
      image: body.image ?? null,
      timeout_minutes: body.timeout_minutes,
    },
    limit,
  );
  if (result === "quota") throw quotaExceeded("machines", limit);
  if (result === "taken") throw new HttpError(409, "a machine with this name already exists");
  return Response.json(machineView.parse(result), { status: 201 });
}

/** Pauses the sandbox and keeps its memory. A machine with no sandbox, or one already paused, is left as it is. */
export async function pauseMachine(ctx: RouteContext): Promise<Response> {
  const { user, userId, row } = await machineOf(ctx);
  if (row.provider_sandbox_id === null || row.state === "paused") return Response.json(machineView.parse(row));
  const driver = CLOUD_PROVIDERS[row.provider];
  const apiKey = await requireKey(ctx.env, user, userId, row);
  await providerCall(driver, () => driver.pause(apiKey, row.provider_sandbox_id!));
  await user.updateMachine(userId, row.id, "paused");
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
  const driver = CLOUD_PROVIDERS[running.provider];
  const stdout = await providerCall(driver, () => driver.run(apiKey, running.provider_sandbox_id!, "echo ok", running.timeout_minutes));
  return Response.json({ ...machineView.parse(running), ok: stdout.trim() === "ok" });
}

/** Destroys the sandbox first. If that fails the machine stays, so no sandbox is left without its record. */
export async function deleteMachine(ctx: RouteContext): Promise<Response> {
  const { user, userId, row } = await machineOf(ctx);
  if (row.provider_sandbox_id !== null) {
    const apiKey = await requireKey(ctx.env, user, userId, row);
    await providerCall(CLOUD_PROVIDERS[row.provider], () => CLOUD_PROVIDERS[row.provider].destroy(apiKey, row.provider_sandbox_id!));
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
  return Response.json(Object.entries(CLOUD_PROVIDERS).map(([name, driver]) => ({ name, timeout_minutes: driver.timeout })));
}

