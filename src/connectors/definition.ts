// The shape of a git connector definition. A connector here is a git forge (GitHub, GitLab, Bitbucket) whose credential is given to the
// sandbox itself, for git and its CLI. Tool access is not a connector: it comes from Composio (src/composio/). A definition is reviewed
// code: its data is parsed by ConnectorDefinition, and its hooks are the few functions data cannot express.

import { z } from "zod";

export type Env = Record<string, unknown>;

/** A file a sandbox is given before its harness runs: an absolute path, its content and its mode (for example 755). */
export interface SandboxFile { path: string; content: string; mode: string }

/** The connection a launch may use, as the planner reads it. */
export interface ToolConnection { id: string; account: string; sealed: Uint8Array | null; details: unknown; access: string }

const fn = <T extends (...args: never[]) => unknown>() => z.custom<T>((v) => typeof v === "function");

/** The hooks of one connector, built for the process that runs them with that process's env. */
export interface Hooks {
  /** The canonical form of the connector's options (sorted lists, for example). */
  options?(raw: unknown): unknown;
  /** The connection's own scope when it covers the options, or the reason it does not. */
  covers?(connection: ToolConnection, options: unknown): { scope: unknown } | { reason: string };
  /** The sandbox's environment for one planned connector. Never a credential the sandbox must not hold. */
  sandbox?(input: { connection: ToolConnection; scope: unknown; session: string; key?: string }): Record<string, string>;
  /** Files a sandbox needs for its tools, and the directories to put first on its PATH (a connector's helpers). */
  sandboxFiles?(input: { connection: ToolConnection; scope: unknown; session: string; key?: string }): { files: SandboxFile[]; path: string[] };
  /** Files a sandbox needs in its system (under /etc or /usr/local/bin), placed as root. Best effort. */
  systemFiles?(input: { connection: ToolConnection; scope: unknown; session: string; key?: string }): SandboxFile[];
  /**
   * For `secret` connects with optional extra fields (for example a self-managed forge base URL): account, plaintext to seal, and details.
   * Absent: the API seals the key alone with an empty account.
   */
  directStore?(input: { key: string } & Record<string, unknown>): { account: string; plain: string; details: Record<string, unknown> };
}

/** An env key a connector reads. Its hooks see only the keys they declare (envOf). */
export const EnvEntry = z.strictObject({ schema: z.instanceof(z.ZodType) });
export type EnvEntry = z.infer<typeof EnvEntry>;

export const ConnectorDefinition = z.object({
  name: z.string().regex(/^[a-z][a-z0-9-]{0,30}$/),
  /** The env keys the hooks read. */
  env: z.record(z.string(), EnvEntry),
  /** `none`: the connection is made by the app (a GitHub App installation). `secret`: the person pastes a key. */
  connect: z.enum(["none", "secret"]),
  /** The fields a client asks for when it makes a `secret` connection, in order. A `secret` field is typed hidden. */
  fields: z.array(z.object({ name: z.string(), label: z.string(), secret: z.boolean().default(false) })).optional(),
  /**
   * A way to connect with no key pasted, beside `secret`. `github-app`: GitHub's device flow through a GitHub App, which gives a user token
   * that renews itself (src/connectors/github/sign-in.ts).
   */
  signIn: z.enum(["github-app"]).optional(),
  /** The connector's options, parsed by its own schema. */
  options: z.custom<z.ZodType>((v) => v instanceof z.ZodType).optional(),
  /** The options a launch wires the connector with. Absent: the connector is not wired by default. */
  defaults: z.unknown().optional(),
  /** The noun for one connection, as the planner names a skipped one. */
  unit: z.string().optional(),
  /** `one` (default): a launch uses one connection of the connector. `all`: every usable connection is wired. */
  perTurn: z.enum(["one", "all"]).default("one"),
  /** Token shapes the credential scanner refuses. */
  secretPatterns: z.array(z.object({ kind: z.string(), re: z.instanceof(RegExp) })).default([]),
  hooks: fn<(env: Env) => Hooks>(),
});
export type Definition = z.infer<typeof ConnectorDefinition>;

/** Builds a definition with its hooks typed by the env keys it declares. */
export function defineConnector<E extends Record<string, EnvEntry>>(
  def: Omit<z.input<typeof ConnectorDefinition>, "env" | "hooks"> & { env: E; hooks: (env: { [K in keyof E]: z.output<E[K]["schema"]> }) => Hooks },
): Definition {
  return ConnectorDefinition.parse({ ...def, hooks: (env: Env) => def.hooks(env as never) });
}

/** The env a definition's hooks see: only the keys it declares, so a hook cannot read another connector's. */
export const envOf = (def: Definition, cfg: Env): Env => Object.fromEntries(Object.keys(def.env).map((key) => [key, cfg[key]]));
