// The `agentbase` CLI: init, run (attach) and machines, plus the provider keys and connections a session needs. A
// thin client of the local API: one command table, and each command is a few lines.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { z } from "zod";
import { agentNamed } from "../agents/registry.ts";
import { Config, loadConfig, RANDOM_BYTES } from "../config.ts";
import { ConnectionName, DEFAULT_CONNECTION, ProviderName, SandboxProviderName } from "../sandbox/record.ts";
import type { KeyField } from "../sandbox/sandbox.ts";
import { AgentSessionRow, ConnectionAccess, ProviderConnection, ToolConnectionView } from "../storage/entities.ts";
import { init as initStore } from "../storage/store.ts";
import { open } from "../adapters/sqlite-node.ts";
import { api, route } from "./api.ts";
import { attach } from "./agent-shell.ts";
import { headless } from "./headless.ts";
import { PermissionMode } from "../contract/sessions.ts";
import { pickRepo } from "./pick.ts";
import { DEFAULT_GIT_PROVIDER } from "../connectors/git/registry.ts";
import { AGENT_LIST } from "../agents/registry.ts";
import { CredentialKind, type AgentProvider } from "../agents/agent.ts";
import { CliError, configPath } from "./config.ts";
import { chooseServer, settings } from "./servers.ts";
import { columns, flag, need } from "./args.ts";
import { serverAdd, serverList, serverRemove, serverUse, signIn, signOut, tokensCreate, tokensList, tokensRevoke } from "./accounts.ts";
import { serveDevice } from "./daemon.ts";
import { acp } from "../acp/main.ts";

type Command = (args: string[]) => Promise<void>;


/** Opens a page in the browser. Best effort: when no browser opens, the address was already printed. */


/**
 * `init`: writes config.json with a new local token and sealing key, then creates the database and its one user row.
 * It refuses to run twice, so a token is never replaced under a running service.
 */
async function init(): Promise<void> {
  const path = configPath();
  if (existsSync(path)) throw new CliError(`${path} already exists; init runs once`);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const file = { token: randomBytes(RANDOM_BYTES).toString("base64url"), sealKey: randomBytes(RANDOM_BYTES).toString("base64") };
  writeFileSync(path, JSON.stringify(file, null, 2), { mode: 0o600 });
  const config = loadConfig(path);
  const db = open(config.dbFile);
  try {
    initStore(db);
  } finally {
    db.close();
  }
  console.log(`initialized ${dirname(path)}: token and sealing key in ${path}`);
}

/**
 * The machine flags `machines create` reads, as the numbers and words the server expects. Numbers are read as integers, so a typo is refused.
 */
const MachineFlags = z.object({
  name: z.string().min(1),
  provider: ProviderName,
  cpu: z.coerce.number().int().positive().optional(),
  memory_gib: z.coerce.number().int().positive().optional(),
  timeout_minutes: z.coerce.number().int().positive().optional(),
  image: z.string().min(1).optional(),
  connection: ConnectionName.optional(),
});
/** What `sessions` shows: the session's id, its agent, its repo, and when it started. */
const AgentSessionView = AgentSessionRow.pick({ id: true, agent: true, repo: true, created_at: true });

/**
 * `machines create <name> --provider <provider> [--cpu N] [--memory-gib N] [--timeout-minutes N] [--image I] [--connection C]`, where the
 * provider is any name in the sandbox registry (src/sandbox/index.ts),
 * or `machines create <name> --provider device` (docs/devices.md): a computer the owner runs the daemon on, whose token is shown once.
 */
async function machinesCreate(args: string[]): Promise<void> {
  const spec = MachineFlags.parse({
    name: args[0], provider: flag(args, "--provider"), cpu: flag(args, "--cpu"), memory_gib: flag(args, "--memory-gib"),
    timeout_minutes: flag(args, "--timeout-minutes"), image: flag(args, "--image"), connection: flag(args, "--connection"),
  });
  if (spec.provider === "device") {
    if (Object.entries(spec).some(([key, v]) => !["name", "provider"].includes(key) && v !== undefined)) {
      throw new CliError("a device has its computer's own size, image and connection: remove those flags");
    }
    // The one-time reply of a device: the machine, and the token the daemon on the computer presents (docs/devices.md).
    const made = await route("POST /machines", { body: { name: spec.name, provider: "device" } });
    if (made.token === undefined) throw new CliError("the server did not return the device's token");
    console.log(`device ${made.name} registered. Its token is shown once; copy it now:\n${made.token}`);
    console.log(`run this on the computer: agentbase daemon --token ${made.token}`);
    return;
  }
  const machine = await route("POST /machines", { body: Object.fromEntries(Object.entries(spec).filter(([, v]) => v !== undefined)) });
  console.log(columns([machine.name, machine.provider, machine.state]));
}

async function machinesList(): Promise<void> {
  const rows = await route("GET /machines");
  if (rows.length === 0) console.log(`no machines yet: machines create <name> --provider <${providerNames()}>`);
  for (const m of rows) console.log(columns([m.name, m.provider, m.state]));
}

const ApiTokenNew = z.object({ name: z.string(), token: z.string() });
const ApiTokenView = z.object({ name: z.string(), created_at: z.string(), last_used_at: z.string().nullable(), revoked_at: z.string().nullable() });

/** Makes an API token. Its value is printed once, here, and the server keeps only its hash. */
async function tokenNew([name]: string[]): Promise<void> {
  const made = await api("POST", "/tokens", ApiTokenNew, { body: { name: need(name, "token name") } });
  console.log(`token ${made.name}. Its value is shown once; copy it now:\n${made.token}`);
}

async function tokenList(): Promise<void> {
  const rows = await api("GET", "/tokens", z.array(ApiTokenView));
  for (const t of rows) console.log(columns([t.name, t.revoked_at ? "revoked" : "active", t.last_used_at ?? "never used"]));
}

async function tokenRevoke([name]: string[]): Promise<void> {
  await api("DELETE", `/tokens/${encodeURIComponent(need(name, "token name"))}`, z.unknown());
  console.log(`revoked ${name}`);
}

async function machinesDelete([name]: string[]): Promise<void> {
  await route("DELETE /machines/:id", { params: { id: need(name, "machine name") } });
  console.log(`deleted ${name}`);
}

/**
 * reads one line with echo off. It needs a terminal, so the key never comes from a flag, an argument or a pipe that
 * a shell history or a process list could keep.
 */
function hiddenLine(question: string): Promise<string> {
  if (!process.stdin.isTTY) throw new CliError("this needs a terminal, so the key is entered hidden");
  const { stdin } = process;
  process.stdout.write(question);
  return new Promise((resolve, reject) => {
    let typed = "";
    const finish = (settle: () => void) => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write("\n");
      settle();
    };
    const onData = (chunk: Buffer) => {
      for (const ch of chunk.toString("utf8")) {
        if (ch === "\r" || ch === "\n") return finish(() => resolve(typed));
        if (ch === "\u0003") return finish(() => reject(new CliError("cancelled")));
        typed = ch === "\u007f" || ch === "\b" ? typed.slice(0, -1) : typed + ch;
      }
    };
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onData);
  });
}

/** Asks each field on the terminal: the plain ones first, then the secret ones hidden. Returns the answers by field name. */
async function askFields(fields: readonly KeyField[]): Promise<Record<string, string>> {
  const values: Record<string, string> = {};
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (const field of fields.filter((f) => !f.secret)) values[field.name] = (await rl.question(`${field.label}: `)).trim();
  } finally {
    rl.close();
  }
  for (const field of fields.filter((f) => f.secret)) values[field.name] = await hiddenLine(`${field.label}: `);
  return values;
}

const SandboxProviderInfo = z.object({ name: z.string(), keyFields: z.array(z.object({ name: z.string(), label: z.string(), secret: z.boolean() })).optional() });

/**
 * the key is sent once, checked by the server, sealed and never printed or saved here. A provider whose key has parts (its keyFields,
 * as the service lists them) is asked one part at a time, the secret ones hidden.
 */
async function providerAdd([provider, name]: string[]): Promise<void> {
  const p = SandboxProviderName.parse(need(provider, "provider"));
  const fields = (await api("GET", "/sandbox-providers", z.array(SandboxProviderInfo))).find((info) => info.name === p)?.keyFields;
  if (fields && !process.stdin.isTTY) throw new CliError("this needs a terminal, so the key is entered hidden");
  const secret = fields ? { fields: await askFields(fields) } : { key: await hiddenLine(`${p} API key: `) };
  const saved = await api("POST", "/providers", ProviderConnection, { body: { provider: p, name: name ?? DEFAULT_CONNECTION, ...secret } });
  console.log(`${saved.provider} connection ${saved.name} saved`);
}

async function providerList(): Promise<void> {
  const rows = await api("GET", "/providers", z.array(ProviderConnection));
  if (rows.length === 0) console.log("no provider connections yet: provider add <provider>");
  for (const r of rows) console.log(columns([r.provider, r.name, r.updated_at]));
}

async function providerRemove([provider, name]: string[]): Promise<void> {
  const p = SandboxProviderName.parse(need(provider, "provider"));
  const connection = ConnectionName.parse(name ?? DEFAULT_CONNECTION);
  await api("DELETE", `/providers/${p}?name=${encodeURIComponent(connection)}`, z.unknown());
  console.log(`removed ${p} connection ${connection}`);
}

// --- Connections. A connector that takes a key reads it hidden. Which connectors exist, and how each connects, is the
// service's answer (GET /connectors), not a list here. ---

const ConnectorList = z.array(z.object({
  name: z.string(), connect: z.enum(["secret", "upstream"]),
  fields: z.array(z.object({ name: z.string(), label: z.string(), secret: z.boolean().default(false) })).optional(),
}));
const ToolSaved = z.object({ id: z.uuid(), connector: z.string(), account: z.string().optional(), access: ConnectionAccess.optional(), host: z.string().nullish() });

/** `connect <connector>`: a key (or token) is typed once, hidden. The connector's kind comes from the service. */
async function connect([name]: string[]): Promise<void> {
  const connector = need(name, "connector");
  const offered = await api("GET", "/connectors", ConnectorList);
  const found = offered.find((c) => c.name === connector);
  // A name that is not a git connector is a tool: a Composio toolkit slug, enabled and connected here.
  if (!found) return connectTool(connector);
  if (found.connect === "secret") {
    const extras: Record<string, string> = {};
    const optional = (found.fields ?? []).filter((f) => !f.secret);
    if (optional.length > 0) {
      if (!process.stdin.isTTY) throw new CliError(`connect ${connector} needs a terminal for its fields`);
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        for (const field of optional) {
          const value = (await rl.question(`${field.label}: `)).trim();
          if (value) extras[field.name] = value;
        }
      } finally {
        rl.close();
      }
    }
    const key = await hiddenLine(`${connector} API key: `);
    const saved = await api("POST", "/connections", ToolSaved, { body: { connector, key, ...extras } });
    console.log(`${connector} connection saved${saved.host ? ` (${saved.host})` : ""}`);
    return;
  }
  return connectUpstream(connector, found.fields ?? []);
}

/**
 * an address and its header are typed here, one field at a time, as the service lists them. A secret field is typed hidden, as a
 * key is, so it never comes from a flag, an argument or a pipe.
 */
async function connectUpstream(name: string, fields: readonly KeyField[]): Promise<void> {
  if (!process.stdin.isTTY) throw new CliError(`connect ${name} needs a terminal, so the secret fields are entered hidden`);
  const values = await askFields(fields);
  const saved = await api("POST", "/connections", ToolSaved, { body: { connector: name, ...values } });
  console.log(`${name} connection ${saved.account ?? ""} saved${saved.host ? ` (${saved.host})` : ""}`);
}

// --- Tools. A tool is a Composio toolkit slug (gmail, slack, ...). Enabling checks it with Composio; connecting prints the link to approve. ---

const ToolRow = z.object({ tool: z.string() });
const ToolLink = z.object({ url: z.string() });

/** Enables a tool on the server, which checks the slug with Composio. */
async function enableTool(tool: string): Promise<void> {
  await api("POST", `/tools/${encodeURIComponent(tool)}/enable`, z.unknown());
}

/** Enables a tool and prints the link that connects it. The next launch that uses the tool starts once it is connected. */
async function connectTool(tool: string): Promise<void> {
  await enableTool(tool);
  const link = await api("POST", `/tools/${encodeURIComponent(tool)}/connect`, ToolLink);
  console.log(`open this link to connect ${tool}; the next launch that uses it starts once it is connected:\n${link.url}`);
}

async function toolsList(): Promise<void> {
  const rows = await api("GET", "/tools", z.array(ToolRow));
  if (rows.length === 0) console.log("no tools enabled yet: tools enable <tool>, for example tools enable gmail");
  for (const r of rows) console.log(r.tool);
}

async function toolsEnable(args: string[]): Promise<void> {
  const tool = need(args[0], "tool");
  await enableTool(tool);
  console.log(`${tool} enabled: connect it with connect ${tool}`);
}

async function toolsDisable(args: string[]): Promise<void> {
  const tool = need(args[0], "tool");
  await api("DELETE", `/tools/${encodeURIComponent(tool)}`, z.unknown());
  console.log(`${tool} disabled`);
}

async function connectList(): Promise<void> {
  // A GitHub App sign-in (made in the desktop app) names the login it signed in as.
  const rows = await api("GET", "/connections", z.array(ToolConnectionView.extend({ signed_in_as: z.string().optional() })));
  if (rows.length === 0) console.log("no connections yet: connect <connector>");
  for (const r of rows) console.log(columns([r.connector, r.signed_in_as ?? (r.account || "-"), r.access, r.broken ? `broken: ${r.broken}` : "ok"]));
}

async function disconnect(args: string[]): Promise<void> {
  const connector = need(args[0], "connector");
  const account = flag(args, "--account");
  const rows = (await api("GET", "/connections", z.array(ToolConnectionView)))
    .filter((r) => r.connector === connector && (account === undefined || r.account === account));
  if (rows.length !== 1) throw new CliError(rows.length === 0 ? `no ${connector} connection` : `several ${connector} connections: name one with --account`);
  await api("DELETE", `/connections/${rows[0]!.id}`, z.unknown());
  console.log(`removed ${connector} connection`);
}

/**
 * `login <agent> [--api-key]`: the agent's login on this computer, as the agent keeps it (src/agents/<name>/login.ts),
 * or with --api-key a key typed hidden, made into the agent's login file. It is sent to the service, which stores it sealed. A sign-in holds
 * the refresh token too, which is what lets a sandbox keep the login current.
 */
async function login(agent: AgentProvider, args: string[]): Promise<void> {
  const credentials = args.includes("--api-key") ? await apiKeyLogin(agent) : agent.login.local();
  try {
    agent.login.parse(credentials);
  } catch {
    throw new CliError(`the ${agent.name} login on this computer is not in the expected form: sign in with ${agent.name} again`);
  }
  const saved = await api("POST", "/subscriptions", z.object({ provider: z.string(), expires_at: z.string() }), { body: { provider: agent.login.provider, credentials } });
  console.log(`${agent.name} login connected; expected to last until ${saved.expires_at}`);
}

/** The login file for an API key typed hidden. Refused for an agent whose login holds no key, and for a key that is not this agent's. */
async function apiKeyLogin(agent: AgentProvider): Promise<string> {
  const { fromApiKey } = agent.login;
  if (!fromApiKey) throw new CliError(`${agent.name} takes no API key here: sign in with ${agent.name}, then run login ${agent.binary}`);
  const key = (await hiddenLine(`${agent.login.provider} API key: `)).trim();
  if (agent.login.kindOf(key) !== CredentialKind.enum["api-key"]) throw new CliError(`this is not a ${agent.login.provider} API key; nothing was stored`);
  return fromApiKey(key);
}

/**
 * `<agent> <machine> [--repo <url> | --pick] [--resume <session>]`: the agent in a machine, in this terminal. A new session works in its
 * own git worktree of `--repo` (or of the repo `--pick` lists and the person chooses) when one is named, and has its own conversation.
 * `--resume` picks up an earlier session (see `sessions`). Several sessions can run on one machine. Its exit code is this command's.
 * With `--headless --prompt <text>` (or `-p`) there is no terminal UI: one turn runs and its events and answer are printed (src/cli/headless.ts).
 */
function agentCommand(agent: AgentProvider) {
  return async (args: string[]): Promise<void> => {
    const name = need(args[0] && !args[0].startsWith("--") ? args[0] : undefined, "machine name");
    const pick = args.includes("--pick");
    if (pick && flag(args, "--repo") !== undefined) throw new CliError("--pick and --repo both name a repo: give one");
    if (pick && flag(args, "--resume") !== undefined) throw new CliError("--pick starts a new session; --resume already has its repo");
    const repo = pick ? await pickRepo(DEFAULT_GIT_PROVIDER) : flag(args, "--repo");
    if (args.includes("--headless")) {
      const prompt = flag(args, "--prompt") ?? flag(args, "-p");
      if (prompt === undefined || prompt.trim() === "") throw new CliError("--headless needs --prompt <text> (or -p <text>)");
      const permissions = flag(args, "--permissions");
      const policy = permissions === undefined ? undefined : PermissionMode.parse(permissions);
      process.exitCode = await headless(name, { agent: agent.name, prompt, repo, resume: flag(args, "--resume"), policy, verbose: args.includes("--verbose") });
      return;
    }
    process.exitCode = await attach(name, { agent: agent.name, repo, resume: flag(args, "--resume"), verbose: args.includes("--verbose") });
  };
}

/** `sessions <machine>`: the agent sessions on a machine, newest first, with the id `claude --resume` or `codex --resume` takes. */
async function sessions([name]: string[]): Promise<void> {
  const rows = await api("GET", `/machines/${encodeURIComponent(need(name, "machine name"))}/sessions`, z.array(AgentSessionView));
  if (rows.length === 0) console.log(`no sessions on ${name} yet: agentbase ${AGENT_LIST.map((a) => a.binary).join(" or agentbase ")} ${name}`);
  for (const r of rows) console.log(columns([r.id, r.agent, r.repo ?? "-", r.created_at]));
}

/**
 * `daemon --token <token>` (docs/devices.md): runs on the computer that is a device. The token comes from --token or
 * AGENTBASE_DEVICE_TOKEN. It is never printed.
 */
async function daemon(args: string[]): Promise<void> {
  const token = flag(args, "--token") ?? process.env.AGENTBASE_DEVICE_TOKEN;
  if (!token) throw new CliError("device token: --token or AGENTBASE_DEVICE_TOKEN");
  // --server names the service (for example a tunnel's https address). Without it, the address the config names is used; a computer with no config
  // dials the address the config schema defaults to.
  const defaults = Config.parse({});
  const base = flag(args, "--server") ?? (existsSync(configPath()) ? (await settings()).url : `http://${defaults.host}:${defaults.port}`);
  const stop = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => stop.abort());
  console.log(`device daemon serving ${base}`);
  await serveDevice(base, token, stop.signal);
}

/** `serve`: the server, loaded only for this command so the others start fast. */
const serve: Command = async () => (await import("../api/serve.ts")).serve();

/** A command: what it runs, the arguments it takes, and the one line `--help` shows for it. */
interface CommandEntry { run: Command; args: string; help: string }

const providerNames = () => [...SandboxProviderName.options, "device"].join("|");

/** Every command, in the order `--help` lists them. One command per agent, named as its binary is: `claude <machine>`, `login claude`. */
const commands = new Map<string, CommandEntry>([
  ["init", { run: init, args: "", help: "create the data dir, config.json (token, sealing key) and the database; runs once" }],
  ["serve", { run: serve, args: "", help: "run the API in this terminal (Ctrl-C stops it)" }],
  ["server add", { run: serverAdd, args: "<name> <url>", help: "add a server by https address (http only on a loopback address)" }],
  ["server use", { run: serverUse, args: "<name>", help: "make a server the one commands talk to" }],
  ["server list", { run: serverList, args: "", help: "list servers, the current one marked, and whether each is signed in" }],
  ["server remove", { run: serverRemove, args: "<name>", help: "end the sign-in there and forget the server" }],
  ["login", { run: signIn, args: "[--no-browser]", help: "sign in to the current server (or --server NAME) in the browser; local needs none" }],
  ["logout", { run: signOut, args: "", help: "end the sign-in to the current server and remove its tokens" }],
  ["tokens create", { run: tokensCreate, args: "<name> [--scopes a,b] [--expires-in-days N]", help: "create an API token, shown once; default scopes machines:read,sessions:write" }],
  ["tokens list", { run: tokensList, args: "", help: "list API tokens on the current server" }],
  ["tokens revoke", { run: tokensRevoke, args: "<id>", help: "revoke an API token" }],
  ["provider add", { run: providerAdd, args: "<provider> [name]", help: "save a sandbox provider key (typed hidden)" }],
  ["provider list", { run: providerList, args: "", help: "list saved sandbox provider keys" }],
  ["provider remove", { run: providerRemove, args: "<provider> [name]", help: "remove a sandbox provider key" }],
  ["machines create", { run: machinesCreate, args: "<name> --provider <provider> [--cpu N] [--memory-gib N] [--timeout-minutes N] [--image I] [--connection C]", help: "create a machine on a sandbox provider, or register a device" }],
  ["machines list", { run: machinesList, args: "", help: "list machines and their state" }],
  ["machines delete", { run: machinesDelete, args: "<name>", help: "delete a machine and its sandbox" }],
  ["token new", { run: tokenNew, args: "<name>", help: "make an API token for another client; its value is shown once" }],
  ["token list", { run: tokenList, args: "", help: "list API tokens: name, whether active, when last used" }],
  ["token revoke", { run: tokenRevoke, args: "<name>", help: "revoke an API token; the last working one cannot be revoked" }],
  ...AGENT_LIST.map((a) => [`login ${a.binary}`, { run: (args: string[]) => login(a, args), args: a.login.fromApiKey ? "[--api-key]" : "", help: a.login.fromApiKey ? `store your ${a.name} sign-in from this computer, or an API key with --api-key` : `store your ${a.name} sign-in from this computer` }] as const),
  ...AGENT_LIST.map((a) => [a.binary, { run: agentCommand(a), args: "<machine> [--repo <url> | --pick] [--resume <session>] [--verbose] [--headless --prompt|-p <text> [--permissions ask|edits|all]]", help: `run ${a.name} on a machine in this terminal; with --headless, run one turn of the prompt, print its events and answer, and exit 0 when it ends normally` }] as const),
  ["sessions", { run: sessions, args: "<machine>", help: "list agent sessions on a machine, newest first" }],
  ["connect", { run: connect, args: "<connector|tool>", help: "connect a git connector, or enable a tool and print the link that connects it" }],
  ["tools", { run: toolsList, args: "", help: "list the tools you have enabled (Composio toolkit slugs)" }],
  ["tools enable", { run: toolsEnable, args: "<tool>", help: "enable a tool, checked with Composio" }],
  ["tools disable", { run: toolsDisable, args: "<tool>", help: "disable a tool" }],
  ["tools connect", { run: (args: string[]) => connectTool(need(args[0], "tool")), args: "<tool>", help: "print the link that connects a tool" }],
  ["connect list", { run: connectList, args: "", help: "list your connections" }],
  ["disconnect", { run: disconnect, args: "<connector> [--account A]", help: "remove a connection" }],
  ["acp", { run: acp, args: "--machine <name> [--client <id>] [--permissions ask|edits|all] [--cwd <path>] [--check]", help: "serve an ACP agent on stdio for editors such as Zed" }],
  ["daemon", { run: daemon, args: "--token <token> [--server <url>]", help: "run on a computer registered as a device machine" }],
]);

const PackageFile = z.object({ version: z.string() });
/** The package's version, from its own package.json. */
const version = () => PackageFile.parse(JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"))).version;

const usage = () => {
  const lines = [...commands].map(([name, c]) => [`agentbase ${name}${c.args ? " " + c.args : ""}`, c.help] as const);
  return [
    "usage: agentbase <command> [arguments]",
    "",
    ...lines.map(([call, help]) => `  ${call}\n      ${help}`),
    "",
    `providers: ${providerNames()}`,
    "agentbase --version prints the version.",
  ].join("\n");
};

/**
 * `--server NAME` picks the server for this one command, anywhere on the line. `daemon` keeps its own `--server`, which is an address.
 */
function takeServer(argv: string[]): string[] {
  if (argv[0] === "daemon") return argv;
  const at = argv.indexOf("--server");
  if (at < 0) return argv;
  chooseServer(need(argv[at + 1], "a server name after --server"));
  return [...argv.slice(0, at), ...argv.slice(at + 2)];
}

/** Two-word commands are matched first (`machines list`), then one-word ones (`run`). */
export async function run(argv: string[]): Promise<void> {
  const [first = "", second = "", ...rest] = takeServer(argv);
  if (first === "--version" || first === "-v") return void console.log(version());
  if (first === "" || first === "--help" || first === "-h") return void console.log(usage());
  const pair = commands.get(`${first} ${second}`);
  const command = pair ?? commands.get(first);
  if (!command) throw new CliError(usage());
  await command.run(pair ? rest : second ? [second, ...rest] : []);
}
