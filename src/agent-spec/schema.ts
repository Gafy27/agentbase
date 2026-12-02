// The v1 agent spec: parse one YAML file, validate it, and fill defaults (P1.1 D1-D3, D7).
//
// Field names for the portable parts follow UAP (agent, instructions, mcp_servers,
// secrets with used_by, permissions allow/deny, env, ${NAME} placeholders), per
// https://universalagentprotocol.io/docs/format/. Harness, model and sandbox sit in
// their own blocks, as in P1.1 D2. Unknown fields are rejected (Q3, proposed option A).
//
// Validation collects every issue before it returns, so one failed apply lists all errors.

import { parseDocument } from "yaml";
import { z } from "zod";
import { findCredentialKinds } from "./secret-scan.ts";

export const HARNESSES = ["claude-code", "codex"] as const;
export type Harness = (typeof HARNESSES)[number];

export const PROVIDERS = ["e2b", "daytona", "instabox", "freestyle"] as const;
export type Provider = (typeof PROVIDERS)[number];

export interface SpecIssue {
  path: string;
  message: string;
}

export interface Instruction {
  name: string;
  content: { text: string };
}

export interface McpServer {
  name: string;
  transport: "http";
  url: string;
  headers: Record<string, string>;
}

export interface Rule {
  tool: string;
  match: string | null;
}

export interface Secret {
  name: string;
  description: string;
  used_by: string[];
}

export interface SandboxSpec {
  provider: Provider;
  /** E2B: null means the base image's own size. */
  cpu: number | null;
  memory_gib: number | null;
  timeout_minutes: number;
  image: string | null;
  /** P5.1: the named sandbox record this agent runs on, or null for a fresh machine per session. */
  id: string | null;
  /** P8.1 D7: the provider connection (its stored key) to run on, or null for the provider's only connection. */
  connection: string | null;
}

/** The size of a sandbox record: a sandbox block without its id (P5.1 D1). */
export type SandboxRecord = Omit<SandboxSpec, "id">;

/** P5.1 D1: the id a user chooses for a named sandbox. It never reaches a provider or a shell. */
export const SandboxId = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/, "must be 1 to 63 lowercase letters, digits or dashes, starting with a letter");

/** P8.1 D7: the name of a provider connection, the same shape as a sandbox id. */
const CONNECTION_RE = /^[a-z][a-z0-9-]{0,62}$/;
const CONNECTION_HINT = "must be 1 to 63 lowercase letters, digits or dashes, starting with a letter";
export const ConnectionName = z.string().regex(CONNECTION_RE, CONNECTION_HINT);
/** The name `provider add` uses when none is given (P8.1 D2). */
export const DEFAULT_CONNECTION = "default";

export interface AgentSpec {
  agent: { name: string; description: string };
  run: { harness: Harness; model: { id: string } };
  sandbox: SandboxSpec;
  instructions: Instruction[];
  mcp_servers: McpServer[];
  permissions: { allow: Rule[]; deny: Rule[] };
  secrets: Secret[];
  env: Record<string, string>;
}

export type ParseResult = { ok: true; spec: AgentSpec } | { ok: false; issues: SpecIssue[] };

// ---- sandbox sizes (D7, Q4 proposed option A for E2B) -------------------------------

interface SandboxRules {
  /** Allowed (cpu, memory_gib) pairs; cpu and memory must be set together. */
  pairs?: readonly (readonly [number, number])[];
  /** Independent ranges, used when pairs is not set. */
  cpuRange?: readonly [number, number];
  memoryRange?: readonly [number, number];
  defaults: { cpu: number | null; memory_gib: number | null };
  timeout: { min: number; max: number | null };
}

const SANDBOX_RULES: Record<Provider, SandboxRules> = {
  // E2B fixes CPU and memory per template build. Q4 proposes two prebuilt sizes.
  // The timeout ceiling is the Pro plan's 1,440 minutes (Hobby allows 60; plan is not known at apply).
  e2b: {
    pairs: [
      [2, 4],
      [4, 8],
    ],
    defaults: { cpu: null, memory_gib: null },
    timeout: { min: 1, max: 1440 },
  },
  daytona: {
    cpuRange: [1, 4],
    memoryRange: [1, 8],
    defaults: { cpu: 1, memory_gib: 1 },
    timeout: { min: 1, max: null }, // no documented maximum (B-15)
  },
  instabox: {
    // Pro plan pairs, read as a 2:1 ratio of GiB to vCPU (assumption; see README).
    pairs: [
      [2, 4],
      [4, 8],
      [8, 16],
    ],
    defaults: { cpu: 4, memory_gib: 8 },
    timeout: { min: 5, max: 30 },
  },
  // Freestyle resizes a running VM to any cpu and memory up to the Pro plan's per-VM maximum (32 vCPU, 64 GiB). Unset means the snapshot's size.
  freestyle: {
    cpuRange: [1, 32],
    memoryRange: [1, 64],
    defaults: { cpu: null, memory_gib: null },
    timeout: { min: 1, max: null },
  },
};

export const DEFAULT_TIMEOUT_MINUTES = 10;

// ---- patterns -----------------------------------------------------------------------

const SLUG_RE = /^[a-z][a-z0-9-]{0,62}[a-z0-9]$/;
const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]{0,63}$/;
const TOOL_RE = /^[a-z][a-z0-9_]{0,63}$/;
const HEADER_NAME_RE = /^[A-Za-z0-9-]{1,100}$/;
const MODEL_ID_RE = /^[A-Za-z0-9._:/-]{1,200}$/;
const IMAGE_RE = /^[A-Za-z0-9._:/@-]{1,200}$/;
const PLACEHOLDER_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const WELL_FORMED_PLACEHOLDER_RE = /\$\{[A-Za-z_][A-Za-z0-9_]*\}/g;
const HEADER_PATH_RE = /^mcp_servers\[\d+\]\.headers\.[^.]+$/;

// ---- top level ----------------------------------------------------------------------

type Obj = Record<string, unknown>;

const TOP_LEVEL = ["agent", "run", "sandbox", "instructions", "mcp_servers", "permissions", "secrets", "env"];
const REQUIRED_TOP_LEVEL = ["agent", "run", "sandbox", "instructions"];

/**
 * Parses and validates one agent spec. Returns the spec with defaults filled, or every issue found. `record` is the named
 * sandbox the file's sandbox.id refers to, looked up by the caller (see sandboxIdOf); without it such a file is refused.
 */
export function parseAgentSpec(text: string, record?: SandboxRecord): ParseResult {
  const issues = new Issues();

  const doc = parseDocument(text, { uniqueKeys: true });
  for (const err of doc.errors) issues.add("", `YAML: ${err.message}`);
  if (issues.list.length > 0) return { ok: false, issues: issues.list };

  let root: unknown;
  try {
    root = doc.toJS({ maxAliasCount: 0 }); // v1 has no YAML aliases: they would hide repeated values
  } catch (err) {
    issues.add("", `YAML: ${err instanceof Error ? err.message : String(err)}`);
    return { ok: false, issues: issues.list };
  }
  const obj = readObject(issues, root, "", TOP_LEVEL);
  if (!obj) return { ok: false, issues: issues.list };

  for (const key of REQUIRED_TOP_LEVEL) {
    if (obj[key] === undefined || obj[key] === null) issues.add(key, "is required");
  }

  // Secret scan runs on the raw values, so no credential value reaches an error message.
  walkStrings(root, "", (path, value) => {
    const kinds = findCredentialKinds(value);
    if (kinds.length > 0) {
      issues.add(
        path,
        `looks like a real credential (${kinds[0]}); store the value in the secret manager and reference it as \${NAME} with a secrets entry`,
      );
    }
  });

  // Placeholders are allowed only in mcp_servers headers.
  walkStrings(root, "", (path, value) => {
    if (HEADER_PATH_RE.test(path)) return;
    if (value.includes("${")) {
      issues.add(path, "placeholders (${NAME}) are allowed only in mcp_servers headers");
    }
  });

  const agent = readAgent(issues, obj.agent);
  const run = readRun(issues, obj.run);
  const sandbox = readSandbox(issues, obj.sandbox, record);
  const instructions = readInstructions(issues, obj.instructions);
  const servers = readMcpServers(issues, obj.mcp_servers);
  const permissions = readPermissions(issues, obj.permissions);
  const secrets = readSecrets(issues, obj.secrets);
  const env = readEnv(issues, obj.env);

  checkSecretReferences(issues, root, servers, secrets);
  checkEnvDoesNotShadowSecret(issues, env, secrets);

  if (issues.list.length > 0 || !agent || !run || !sandbox || !instructions || !servers || !permissions || !secrets || !env) {
    return { ok: false, issues: issues.list };
  }

  return {
    ok: true,
    spec: {
      agent,
      run,
      sandbox,
      instructions,
      mcp_servers: servers,
      permissions,
      secrets,
      env,
    },
  };
}

// ---- sections -----------------------------------------------------------------------

function readAgent(issues: Issues, value: unknown): AgentSpec["agent"] | undefined {
  const obj = readObject(issues, value, "agent", ["name", "description"]);
  if (!obj) return undefined;
  const name = readText(issues, obj, "name", "agent", { required: true, pattern: SLUG_RE, patternHint: "must be 2-64 lowercase letters, digits or hyphens" });
  const description = readText(issues, obj, "description", "agent", { max: 500, minLength: 0 }) ?? "";
  return name === undefined ? undefined : { name, description };
}

function readRun(issues: Issues, value: unknown): AgentSpec["run"] | undefined {
  const obj = readObject(issues, value, "run", ["harness", "model"]);
  if (!obj) return undefined;
  const harness = readOneOf(issues, obj, "harness", "run", HARNESSES, true);
  if (obj.model === undefined) issues.add("run.model", "is required");
  const modelObj = readObject(issues, obj.model, "run.model", ["id"]);
  const modelId = modelObj ? readText(issues, modelObj, "id", "run.model", { required: true, pattern: MODEL_ID_RE, patternHint: "must be a model id such as claude-sonnet-5-5" }) : undefined;
  if (harness === undefined || modelId === undefined) return undefined;
  return { harness, model: { id: modelId } };
}

/** The sandbox block's fields that a named sandbox record sets (P5.1 D2). */
const RECORD_KEYS = ["provider", "cpu", "memory_gib", "timeout_minutes", "image", "connection"] as const;
const NamedBlock = z.object({ sandbox: z.object({ id: z.string() }) });

/** The sandbox id an agent file names, read before its record is looked up. Undefined when the file names none. */
export function sandboxIdOf(text: string): string | undefined {
  try {
    const doc = parseDocument(text, { uniqueKeys: true });
    return doc.errors.length > 0 ? undefined : NamedBlock.safeParse(doc.toJS({ maxAliasCount: 0 })).data?.sandbox.id;
  } catch {
    return undefined; // parseAgentSpec reports the same text's error
  }
}

/** A named sandbox's block: the record decides the shape, and a repeated field must equal the record (P5.1 D2). */
function readNamedSandbox(issues: Issues, obj: Obj, record: SandboxRecord | undefined): SandboxSpec | undefined {
  const named = SandboxId.safeParse(obj.id);
  if (!named.success) {
    issues.add("sandbox.id", named.error.issues[0]!.message);
    return undefined;
  }
  if (!record) {
    issues.add("sandbox.id", `no sandbox named ${named.data} in this organization; run sandbox apply first`);
    return undefined;
  }
  const clashes = RECORD_KEYS.filter((key) => isSet(obj[key]) && obj[key] !== record[key]);
  for (const key of clashes) issues.add(`sandbox.${key}`, `the sandbox record sets ${key} to ${record[key]}; remove this field or match the record`);
  if (clashes.length > 0) return undefined;
  // Only the size fields: a store's row may carry more (its org, its state), and none of that belongs in the version.
  const { provider, cpu, memory_gib, timeout_minutes, image, connection } = record;
  return { provider, cpu, memory_gib, timeout_minutes, image, connection, id: named.data };
}

/** A sandbox record's size, checked by the same rules as an agent's sandbox block (P5.1 D1, D7). */
export function parseSandboxRecord(value: unknown): { ok: true; sandbox: SandboxRecord } | { ok: false; issues: SpecIssue[] } {
  const issues = new Issues();
  const sandbox = readSandbox(issues, value);
  if (!sandbox || issues.list.length > 0) return { ok: false, issues: issues.list };
  const { id: _none, ...record } = sandbox;
  return { ok: true, sandbox: record };
}

function readSandbox(issues: Issues, value: unknown, record?: SandboxRecord): SandboxSpec | undefined {
  const obj = readObject(issues, value, "sandbox", ["id", ...RECORD_KEYS]);
  if (!obj) return undefined;
  if (isSet(obj.id)) return readNamedSandbox(issues, obj, record);
  const provider = readOneOf(issues, obj, "provider", "sandbox", PROVIDERS, true);
  if (provider === undefined) return undefined;
  const rules = SANDBOX_RULES[provider];
  const path = "sandbox";

  const cpuSet = isSet(obj.cpu);
  const memSet = isSet(obj.memory_gib);
  const cpuIn = rules.pairs ? [1, 64] : rules.cpuRange!;
  const memIn = rules.pairs ? [1, 128] : rules.memoryRange!;
  const cpuValue = cpuSet ? readInteger(issues, obj, "cpu", path, cpuIn[0], cpuIn[1]) : undefined;
  const memValue = memSet ? readInteger(issues, obj, "memory_gib", path, memIn[0], memIn[1]) : undefined;

  let cpu: number | null;
  let memory: number | null;
  let sizesOk = true;
  if (rules.pairs) {
    const allowed = rules.pairs.map(([c, m]) => `${c} vCPU with ${m} GiB`).join("; ");
    if (!cpuSet && !memSet) {
      cpu = rules.defaults.cpu;
      memory = rules.defaults.memory_gib;
    } else if (cpuSet !== memSet) {
      issues.add(path, `${provider}: cpu and memory_gib must be set together; allowed sizes are ${allowed}`);
      sizesOk = false;
      cpu = null;
      memory = null;
    } else if (cpuValue !== undefined && memValue !== undefined) {
      if (rules.pairs.some(([c, m]) => c === cpuValue && m === memValue)) {
        cpu = cpuValue;
        memory = memValue;
      } else {
        issues.add(path, `${provider}: ${cpuValue} vCPU with ${memValue} GiB is not an allowed size; allowed sizes are ${allowed}`);
        sizesOk = false;
        cpu = null;
        memory = null;
      }
    } else {
      sizesOk = false; // a field-level issue was already reported
      cpu = null;
      memory = null;
    }
  } else {
    cpu = cpuValue ?? rules.defaults.cpu;
    memory = memValue ?? rules.defaults.memory_gib;
    if (cpuSet && cpuValue === undefined) sizesOk = false;
    if (memSet && memValue === undefined) sizesOk = false;
  }

  const timeoutSet = isSet(obj.timeout_minutes);
  const timeoutValue = timeoutSet
    ? readInteger(issues, obj, "timeout_minutes", path, rules.timeout.min, rules.timeout.max ?? Number.MAX_SAFE_INTEGER)
    : DEFAULT_TIMEOUT_MINUTES;
  const image = readText(issues, obj, "image", path, { pattern: IMAGE_RE, patternHint: "must be a provider snapshot or template name" });
  const connection = readText(issues, obj, "connection", path, { pattern: CONNECTION_RE, patternHint: CONNECTION_HINT });

  if (!sizesOk || timeoutValue === undefined) return undefined;
  return {
    provider,
    cpu,
    memory_gib: memory,
    timeout_minutes: timeoutValue,
    image: image ?? null,
    connection: connection ?? null,
    id: null,
  };
}

function readInstructions(issues: Issues, value: unknown): Instruction[] | undefined {
  if (value === undefined) return undefined; // reported as required by the caller
  if (!Array.isArray(value)) {
    issues.add("instructions", "must be a non-empty list of blocks");
    return undefined;
  }
  if (value.length === 0) {
    issues.add("instructions", "must have at least one block");
    return undefined;
  }
  const seen = new Set<string>();
  const out: Instruction[] = [];
  value.forEach((item, i) => {
    const path = `instructions[${i}]`;
    const obj = readObject(issues, item, path, ["name", "content"]);
    if (!obj) return;
    const name = readText(issues, obj, "name", path, { required: true, pattern: SLUG_RE, patternHint: "must be 2-64 lowercase letters, digits or hyphens" });
    if (obj.content === undefined) issues.add(`${path}.content`, "is required");
    const contentObj = readObject(issues, obj.content, `${path}.content`, ["text"]);
    const rawText = contentObj ? readText(issues, contentObj, "text", `${path}.content`, { required: true }) : undefined;
    if (name !== undefined) {
      if (seen.has(name)) issues.add(`${path}.name`, `duplicate block name "${name}"`);
      seen.add(name);
    }
    if (name !== undefined && rawText !== undefined) {
      const text = normalizeText(rawText);
      if (text.length === 0) issues.add(`${path}.content.text`, "must not be blank");
      else out.push({ name, content: { text } });
    }
  });
  return out.length === value.length ? out : undefined;
}

function readMcpServers(issues: Issues, value: unknown): McpServer[] | undefined {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    issues.add("mcp_servers", "must be a list");
    return undefined;
  }
  const seen = new Set<string>();
  const out: McpServer[] = [];
  let ok = true;
  value.forEach((item, i) => {
    const path = `mcp_servers[${i}]`;
    const obj = readObject(issues, item, path, ["name", "transport", "url", "headers"]);
    if (!obj) {
      ok = false;
      return;
    }
    const name = readText(issues, obj, "name", path, { required: true, pattern: SLUG_RE, patternHint: "must be 2-64 lowercase letters, digits or hyphens" });
    if (obj.transport !== "http") issues.add(`${path}.transport`, 'must be "http"; v1 supports remote HTTP servers only');
    const url = readUrl(issues, obj.url, `${path}.url`);
    const headers = readStringMap(issues, obj.headers, `${path}.headers`, HEADER_NAME_RE, "must be an HTTP header name");
    if (name !== undefined) {
      if (seen.has(name)) issues.add(`${path}.name`, `duplicate server name "${name}"`);
      seen.add(name);
    }
    if (name === undefined || url === undefined || headers === undefined || obj.transport !== "http") {
      ok = false;
      return;
    }
    out.push({ name, transport: "http", url, headers });
  });
  return ok ? out.sort((a, b) => a.name.localeCompare(b.name)) : undefined;
}

function readPermissions(issues: Issues, value: unknown): { allow: Rule[]; deny: Rule[] } | undefined {
  if (value === undefined || value === null) return { allow: [], deny: [] };
  const obj = readObject(issues, value, "permissions", ["allow", "deny"]);
  if (!obj) return undefined;
  const allow = readRules(issues, obj.allow, "permissions.allow");
  const deny = readRules(issues, obj.deny, "permissions.deny");
  return allow && deny ? { allow, deny } : undefined;
}

function readRules(issues: Issues, value: unknown, path: string): Rule[] | undefined {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    issues.add(path, "must be a list of rules");
    return undefined;
  }
  const seen = new Set<string>();
  const out: Rule[] = [];
  let ok = true;
  value.forEach((item, i) => {
    const at = `${path}[${i}]`;
    const obj = readObject(issues, item, at, ["tool", "match"]);
    if (!obj) {
      ok = false;
      return;
    }
    const tool = readText(issues, obj, "tool", at, { required: true, pattern: TOOL_RE, patternHint: "must be a lowercase tool name such as bash or read" });
    const match = readText(issues, obj, "match", at, { max: 500 }) ?? null;
    if (tool === undefined) {
      ok = false;
      return;
    }
    const key = `${tool}\u0000${match ?? ""}`;
    if (seen.has(key)) {
      issues.add(at, "duplicate rule");
      ok = false;
      return;
    }
    seen.add(key);
    out.push({ tool, match });
  });
  return ok ? out : undefined;
}

function readSecrets(issues: Issues, value: unknown): Secret[] | undefined {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    issues.add("secrets", "must be a list");
    return undefined;
  }
  const seen = new Set<string>();
  const out: Secret[] = [];
  let ok = true;
  value.forEach((item, i) => {
    const path = `secrets[${i}]`;
    const obj = readObject(issues, item, path, ["name", "description", "used_by"]);
    if (!obj) {
      ok = false;
      return;
    }
    const name = readText(issues, obj, "name", path, { required: true, pattern: SECRET_NAME_RE, patternHint: "must be an upper-case name such as LINEAR_TOKEN" });
    const description = readText(issues, obj, "description", path, { max: 300, minLength: 0 }) ?? "";
    const usedBy = readUsedBy(issues, obj.used_by, `${path}.used_by`);
    if (name !== undefined) {
      if (seen.has(name)) issues.add(`${path}.name`, `duplicate secret name "${name}"`);
      seen.add(name);
    }
    if (name === undefined || usedBy === undefined) {
      ok = false;
      return;
    }
    out.push({ name, description, used_by: [...new Set(usedBy)].sort() });
  });
  return ok ? out.sort((a, b) => a.name.localeCompare(b.name)) : undefined;
}

function readUsedBy(issues: Issues, value: unknown, path: string): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0) {
    issues.add(path, "must be a non-empty list of targets such as mcp_servers/linear");
    return undefined;
  }
  let ok = true;
  const out: string[] = [];
  value.forEach((item, i) => {
    if (typeof item !== "string" || !/^mcp_servers\/[a-z][a-z0-9-]{0,62}[a-z0-9]$/.test(item)) {
      issues.add(`${path}[${i}]`, "must name a server as mcp_servers/<name>");
      ok = false;
      return;
    }
    out.push(item);
  });
  return ok ? out : undefined;
}

function readEnv(issues: Issues, value: unknown): Record<string, string> | undefined {
  if (value === undefined || value === null) return {};
  return readStringMap(issues, value, "env", ENV_NAME_RE, "must be an upper-case environment variable name");
}

// ---- cross-section checks -----------------------------------------------------------

/**
 * Every ${NAME} in a header must be declared, and each declared secret must be used
 * by a server whose header actually references it (P1.1 D3, "references a secret it does not declare").
 */
function checkSecretReferences(
  issues: Issues,
  root: unknown,
  servers: McpServer[] | undefined,
  secrets: Secret[] | undefined,
): void {
  const declared = new Set((secrets ?? []).map((s) => s.name));
  const rawServers = isObject(root) && Array.isArray(root.mcp_servers) ? root.mcp_servers : [];
  const referencedBy = new Map<string, Set<string>>(); // server name -> placeholder names

  rawServers.forEach((item, i) => {
    if (!isObject(item) || typeof item.name !== "string") return;
    const headers = isObject(item.headers) ? item.headers : {};
    for (const [header, value] of Object.entries(headers)) {
      if (typeof value !== "string") continue;
      const path = `mcp_servers[${i}].headers.${header}`;
      if (value.replace(WELL_FORMED_PLACEHOLDER_RE, "").includes("${")) {
        issues.add(path, "malformed placeholder; use ${NAME} with letters, digits and underscores");
      }
      for (const match of value.matchAll(PLACEHOLDER_RE)) {
        const name = match[1]!;
        const set = referencedBy.get(item.name) ?? new Set<string>();
        set.add(name);
        referencedBy.set(item.name, set);
        if (!declared.has(name)) {
          issues.add(path, `references \${${name}}, which secrets does not declare`);
        }
      }
    }
  });

  for (const secret of secrets ?? []) {
    const path = `secrets.${secret.name}`;
    for (const target of secret.used_by) {
      const serverName = target.slice("mcp_servers/".length);
      if (!servers?.some((s) => s.name === serverName)) {
        issues.add(path, `used_by ${target} names no server in mcp_servers`);
        continue;
      }
      if (!referencedBy.get(serverName)?.has(secret.name)) {
        issues.add(path, `used_by ${target}, but that server's headers do not reference \${${secret.name}}`);
      }
    }
  }
}

function checkEnvDoesNotShadowSecret(issues: Issues, env: Record<string, string> | undefined, secrets: Secret[] | undefined): void {
  if (!env || !secrets) return;
  for (const key of Object.keys(env)) {
    if (secrets.some((s) => s.name === key)) {
      issues.add(`env.${key}`, "is declared as a secret; a secret is not an env value");
    }
  }
}

// ---- field readers -----------------------------------------------------------------

class Issues {
  readonly list: SpecIssue[] = [];

  add(path: string, message: string): void {
    this.list.push({ path: path === "" ? "(root)" : path, message });
  }
}

function isObject(value: unknown): value is Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSet(value: unknown): boolean {
  return value !== undefined && value !== null;
}

function child(path: string, key: string): string {
  return path === "" ? key : `${path}.${key}`;
}

function readObject(issues: Issues, value: unknown, path: string, allowed: readonly string[]): Obj | undefined {
  if (value === undefined && path !== "") {
    return undefined; // missing sections are reported by the caller
  }
  if (!isObject(value)) {
    issues.add(path, "must be a mapping");
    return undefined;
  }
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      issues.add(child(path, key), `unknown field; v1 accepts only ${allowed.join(", ")}`);
    }
  }
  return value;
}

interface TextOptions {
  required?: boolean;
  pattern?: RegExp;
  patternHint?: string;
  max?: number;
  minLength?: number;
}

function readText(issues: Issues, obj: Obj, key: string, path: string, opts: TextOptions = {}): string | undefined {
  const at = child(path, key);
  const value = obj[key];
  if (!isSet(value)) {
    if (opts.required) issues.add(at, "is required");
    return undefined;
  }
  if (typeof value !== "string") {
    issues.add(at, "must be a string");
    return undefined;
  }
  const minLength = opts.minLength ?? 1;
  if (value.length < minLength) {
    issues.add(at, "must not be empty");
    return undefined;
  }
  if (opts.max !== undefined && value.length > opts.max) {
    issues.add(at, `must be at most ${opts.max} characters`);
    return undefined;
  }
  if (opts.pattern && !opts.pattern.test(value)) {
    issues.add(at, opts.patternHint ?? `must match ${opts.pattern}`);
    return undefined;
  }
  return value;
}

function readInteger(issues: Issues, obj: Obj, key: string, path: string, min: number, max: number): number | undefined {
  const at = child(path, key);
  const value = obj[key];
  if (typeof value !== "number" || !Number.isInteger(value)) {
    issues.add(at, "must be a whole number");
    return undefined;
  }
  if (value < min || value > max) {
    issues.add(at, `must be between ${min} and ${max}`);
    return undefined;
  }
  return value;
}

function readOneOf<T extends string>(
  issues: Issues,
  obj: Obj,
  key: string,
  path: string,
  allowed: readonly T[],
  required: boolean,
): T | undefined {
  const at = child(path, key);
  const value = obj[key];
  if (!isSet(value)) {
    if (required) issues.add(at, `is required; one of ${allowed.join(", ")}`);
    return undefined;
  }
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    issues.add(at, `must be one of ${allowed.join(", ")}`);
    return undefined;
  }
  return value as T;
}

function readUrl(issues: Issues, value: unknown, path: string): string | undefined {
  if (typeof value !== "string" || value.length === 0) {
    issues.add(path, "is required and must be a string");
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    issues.add(path, "must be an absolute URL");
    return undefined;
  }
  if (url.protocol !== "https:") {
    issues.add(path, "must use https");
    return undefined;
  }
  return value;
}

function readStringMap(
  issues: Issues,
  value: unknown,
  path: string,
  keyPattern: RegExp,
  keyHint: string,
): Record<string, string> | undefined {
  if (value === undefined || value === null) return {};
  if (!isObject(value)) {
    issues.add(path, "must be a mapping");
    return undefined;
  }
  const out: Record<string, string> = {};
  let ok = true;
  for (const [key, item] of Object.entries(value)) {
    const at = child(path, key);
    if (!keyPattern.test(key)) {
      issues.add(at, keyHint);
      ok = false;
      continue;
    }
    if (typeof item !== "string") {
      issues.add(at, "must be a string");
      ok = false;
      continue;
    }
    out[key] = item;
  }
  return ok ? out : undefined;
}

// ---- helpers -----------------------------------------------------------------------

/** Visits every string value with its path. Paths use a.b and list[0] notation. */
function walkStrings(value: unknown, path: string, visit: (path: string, value: string) => void): void {
  if (typeof value === "string") {
    visit(path, value);
  } else if (Array.isArray(value)) {
    value.forEach((item, i) => walkStrings(item, `${path}[${i}]`, visit));
  } else if (isObject(value)) {
    for (const [key, item] of Object.entries(value)) walkStrings(item, child(path, key), visit);
  }
}

/** Normalizes line endings to LF and trims surrounding whitespace, which carries no meaning. */
function normalizeText(value: string): string {
  return value.replace(/\r\n?/g, "\n").trim();
}
