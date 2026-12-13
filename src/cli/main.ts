// The `agentbase` CLI (P20.1, P20.3.1): init, claude (attach) and machines, plus the provider keys and connections a session needs. A
// thin client of the local API: one command table, and each command is a few lines.

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { parseCredentials } from "../claude/native.ts";
import { loadConfig, RANDOM_BYTES } from "../config.ts";
import { ConnectionName, DEFAULT_CONNECTION, PROVIDERS } from "../sandbox/record.ts";
import { ClaudeSessionRow, ConnectionAccess, MachineRow, ProviderConnection, ToolConnectionView } from "../storage/entities.ts";
import { init as initStore, open } from "../storage/store.ts";
import { api } from "./api.ts";
import { attach } from "./claude-shell.ts";
import { CliError, configPath } from "./config.ts";

type Command = (args: string[]) => Promise<void>;

const need = (value: string | undefined, name: string): string => {
  if (value === undefined) throw new CliError(`missing ${name}`);
  return value;
};
const columns = (cells: (string | number | null)[]) => cells.map((c) => String(c ?? "-").padEnd(26)).join("").trimEnd();

const OPEN = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
/** Opens a page in the browser. Best effort: when no browser opens, the address was already printed. */
const openPage = (url: string) => spawn(OPEN, [url], { stdio: "ignore", detached: true }).on("error", () => {}).unref();

/** A flag's value, as in `--cpu 2`, or undefined. */
const flag = (args: string[], name: string) => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] : undefined; };

/**
 * `init` (P20.1.4): writes config.json with a new local token and sealing key (P20.2), then creates the database and its one user row.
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
  provider: z.enum(PROVIDERS),
  cpu: z.coerce.number().int().positive().optional(),
  memory_gib: z.coerce.number().int().positive().optional(),
  timeout_minutes: z.coerce.number().int().positive().optional(),
  image: z.string().min(1).optional(),
  connection: ConnectionName.optional(),
});
/** What a machine shows: its name, provider, size and state. */
const MachineView = MachineRow.pick({ name: true, provider: true, cpu: true, memory_gib: true, state: true });
/** What `sessions` shows: the session's id, its repo, and when it started. */
const ClaudeSessionView = ClaudeSessionRow.pick({ id: true, repo: true, created_at: true });

/** `machines create <name> --provider <e2b|daytona|instabox|freestyle> [--cpu N] [--memory-gib N] [--timeout-minutes N] [--image I] [--connection C]`. */
async function machinesCreate(args: string[]): Promise<void> {
  const spec = MachineFlags.parse({
    name: args[0], provider: flag(args, "--provider"), cpu: flag(args, "--cpu"), memory_gib: flag(args, "--memory-gib"),
    timeout_minutes: flag(args, "--timeout-minutes"), image: flag(args, "--image"), connection: flag(args, "--connection"),
  });
  const machine = await api("POST", "/machines", MachineView, { body: Object.fromEntries(Object.entries(spec).filter(([, v]) => v !== undefined)) });
  console.log(columns([machine.name, machine.provider, machine.state ?? "not started"]));
}

async function machinesList(): Promise<void> {
  const rows = await api("GET", "/machines", z.array(MachineView));
  if (rows.length === 0) console.log("no machines yet: machines create <name> --provider <provider>");
  for (const m of rows) console.log(columns([m.name, m.provider, m.state ?? "not started"]));
}

async function machinesDelete([name]: string[]): Promise<void> {
  await api("DELETE", `/machines/${encodeURIComponent(need(name, "machine name"))}`, z.unknown());
  console.log(`deleted ${name}`);
}

/**
 * P8.1 D2: reads one line with echo off. It needs a terminal, so the key never comes from a flag, an argument or a pipe that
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

/** P8.1: the key is sent once, checked by the server, sealed and never printed or saved here. */
async function providerAdd([provider, name]: string[]): Promise<void> {
  const p = z.enum(PROVIDERS).parse(need(provider, "provider"));
  const key = await hiddenLine(`${p} API key: `);
  const saved = await api("POST", "/providers", ProviderConnection, { body: { provider: p, name: name ?? DEFAULT_CONNECTION, key } });
  console.log(`${saved.provider} connection ${saved.name} saved`);
}

async function providerList(): Promise<void> {
  const rows = await api("GET", "/providers", z.array(ProviderConnection));
  if (rows.length === 0) console.log("no provider connections yet: provider add <provider>");
  for (const r of rows) console.log(columns([r.provider, r.name, r.updated_at]));
}

async function providerRemove([provider, name]: string[]): Promise<void> {
  const p = z.enum(PROVIDERS).parse(need(provider, "provider"));
  const connection = ConnectionName.parse(name ?? DEFAULT_CONNECTION);
  await api("DELETE", `/providers/${p}?name=${encodeURIComponent(connection)}`, z.unknown());
  console.log(`removed ${p} connection ${connection}`);
}

// --- Connections (P12.1 D5, D12; P15.2 D10). A connector that takes a key reads it hidden; a device connector shows a code, then the choice
// the service offers. Which connectors exist, and how each connects, is the service's answer (GET /connectors), not a list here. ---

const ConnectorList = z.array(z.object({
  name: z.string(), connect: z.enum(["secret", "device", "upstream"]),
  fields: z.array(z.object({ name: z.string(), label: z.string(), secret: z.boolean().default(false) })).optional(),
}));
const ToolSaved = z.object({ id: z.uuid(), connector: z.string(), account: z.string().optional(), access: ConnectionAccess.optional(), host: z.string().nullish() });
const Started = z.object({ id: z.uuid(), user_code: z.string(), verification_uri: z.string(), interval: z.number().int(), install_url: z.string().optional() });
const Choices = z.array(z.object({ id: z.number().int(), name: z.string(), items: z.array(z.object({ id: z.number().int(), name: z.string() })) }));
const Poll = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending") }),
  z.object({ status: z.literal("ready"), note: z.string().nullable(), access: z.array(z.string()).min(1), options: Choices }),
]);
const POLL_MS = 5_000;

/** `connect <connector>`: a key is typed once, or a device flow runs. The connector's kind comes from the service. */
async function connect([name]: string[]): Promise<void> {
  const connector = need(name, "connector");
  const found = (await api("GET", "/connectors", ConnectorList)).find((c) => c.name === connector);
  if (!found) throw new CliError(`no connector named ${connector}: connect list shows the connections`);
  if (found.connect === "secret") {
    const key = await hiddenLine(`${connector} API key: `);
    await api("POST", "/connections", ToolSaved, { body: { connector, key } });
    console.log(`${connector} connection saved`);
    return;
  }
  if (found.connect === "upstream") return connectUpstream(connector, found.fields ?? []);
  await connectDevice(connector);
}

/**
 * P15.1 D8: an address and its header are typed here, one field at a time, as the service lists them. A secret field is typed hidden, as a
 * key is, so it never comes from a flag, an argument or a pipe.
 */
async function connectUpstream(name: string, fields: { name: string; label: string; secret: boolean }[]): Promise<void> {
  if (!process.stdin.isTTY) throw new CliError(`connect ${name} needs a terminal, so the secret fields are entered hidden`);
  const values: Record<string, string> = {};
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (const field of fields.filter((f) => !f.secret)) values[field.name] = (await rl.question(`${field.label}: `)).trim();
  } finally {
    rl.close();
  }
  for (const field of fields.filter((f) => f.secret)) values[field.name] = await hiddenLine(`${field.label}: `);
  const saved = await api("POST", "/connections", ToolSaved, { body: { connector: name, ...values } });
  console.log(`${name} connection ${saved.account ?? ""} saved${saved.host ? ` (${saved.host})` : ""}`);
}

/** The code is shown here; the person authorizes at the service, then picks what the connection covers and at what access. */
async function connectDevice(name: string): Promise<void> {
  const started = await api("POST", `/connect/${name}`, Started);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    if (started.install_url) {
      console.log(`1. install the App first, if you have not yet: ${started.install_url}`);
      openPage(started.install_url);
      await rl.question("press Enter once it is installed: ");
    }
    console.log(`${started.install_url ? "2" : "1"}. open ${started.verification_uri} and enter the code ${started.user_code}`);
    openPage(started.verification_uri);
    let poll = await api("POST", `/connect/${name}/${started.id}`, Poll);
    while (poll.status === "pending") {
      await sleep(Math.max(started.interval * 1000, POLL_MS));
      poll = await api("POST", `/connect/${name}/${started.id}`, Poll);
    }
    if (poll.options.length === 0) {
      throw new CliError(`nothing is reachable by you for ${name}${poll.note ? `: install it at ${poll.note}, then run connect ${name} again` : ""}`);
    }
    poll.options.forEach((o, n) => console.log(`${n + 1}. ${o.name} (${o.items.length} items)`));
    const chosen = poll.options[Number(await rl.question("option number: ")) - 1];
    if (!chosen) throw new CliError("no option with that number");
    chosen.items.forEach((item, n) => console.log(`${n + 1}. ${item.name}`));
    const picks = (await rl.question("item numbers, comma-separated, or all: ")).trim();
    const items = picks === "all" ? chosen.items : picks.split(",").map((p) => chosen.items[Number(p) - 1]).filter((item) => item !== undefined);
    if (items.length === 0) throw new CliError("nothing chosen");
    // The first access listed is the default; agents get the narrower one unless the person types the other.
    const [fallback] = poll.access;
    const access = (await rl.question(`access, ${poll.access.join(" or ")} [${fallback}]: `)).trim() || fallback;
    if (!poll.access.includes(access)) throw new CliError(`access is ${poll.access.join(" or ")}`);
    const saved = await api("POST", `/connect/${name}/${started.id}`, ToolSaved, {
      body: { group: chosen.id, items: items.map((item) => item.id), access },
    });
    console.log(`${name} connection for ${saved.account ?? ""} saved (${saved.access ?? access}, ${items.length} items)`);
  } finally {
    rl.close();
  }
}

async function connectList(): Promise<void> {
  const rows = await api("GET", "/connections", z.array(ToolConnectionView));
  if (rows.length === 0) console.log("no connections yet: connect <connector>");
  for (const r of rows) console.log(columns([r.connector, r.account || "-", r.access, r.broken ? `broken: ${r.broken}` : "ok"]));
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
 * P3.3 D2, owner-only: the Claude Code login on this computer, as Claude Code keeps it: the macOS Keychain item, else its credentials file.
 * It holds the refresh token too, which is what lets a sandbox keep the login current (src/claude/native.ts).
 */
function localClaudeLogin(): string {
  if (process.platform === "darwin") {
    const found = spawnSync("security", ["find-generic-password", "-s", "Claude Code-credentials", "-w"], { encoding: "utf8" });
    if (found.status === 0 && found.stdout.trim()) return found.stdout.trim();
  }
  const file = join(homedir(), ".claude", ".credentials.json");
  if (existsSync(file)) return readFileSync(file, "utf8");
  throw new CliError("no Claude Code login on this computer: run claude and sign in, then run login claude again");
}

async function loginClaude(): Promise<void> {
  const credentials = localClaudeLogin();
  try {
    parseCredentials(credentials);
  } catch {
    throw new CliError("the Claude Code login on this computer is not in the expected form: sign in with claude again");
  }
  const saved = await api("POST", "/subscriptions", z.object({ provider: z.string(), expires_at: z.string() }), { body: { provider: "anthropic", credentials } });
  console.log(`claude subscription connected; expected to last until ${saved.expires_at}`);
}

/**
 * `claude <machine> [--repo <url>] [--resume <session>]`: Claude Code in a machine, in this terminal (P18.2). A new session works in its own
 * git worktree of `--repo` when one is named, and has its own conversation. `--resume` picks up an earlier session (see `sessions`).
 * Several sessions can run on one machine. Its exit code is this command's.
 */
async function claude(args: string[]): Promise<void> {
  const name = need(args[0] && !args[0].startsWith("--") ? args[0] : undefined, "machine name");
  process.exitCode = await attach(name, { repo: flag(args, "--repo"), resume: flag(args, "--resume") });
}

/** `sessions <machine>`: the Claude Code sessions on a machine, newest first, with the id `claude --resume` takes. */
async function sessions([name]: string[]): Promise<void> {
  const rows = await api("GET", `/machines/${encodeURIComponent(need(name, "machine name"))}/sessions`, z.array(ClaudeSessionView));
  if (rows.length === 0) console.log(`no sessions on ${name} yet: agentbase claude ${name}`);
  for (const r of rows) console.log(columns([r.id, r.repo ?? "-", r.created_at]));
}

const commands = new Map<string, Command>([
  ["init", init],
  ["claude", claude],
  ["sessions", sessions],
  ["login claude", loginClaude],
  ["machines create", machinesCreate],
  ["machines list", machinesList],
  ["machines delete", machinesDelete],
  ["provider add", providerAdd],
  ["provider list", providerList],
  ["provider remove", providerRemove],
  ["connect", connect],
  ["connect list", connectList],
  ["disconnect", disconnect],
]);

const PackageFile = z.object({ version: z.string() });
/** The package's version, from its own package.json. */
const version = () => PackageFile.parse(JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"))).version;

const usage = () => `usage:\n${[...commands.keys()].map((k) => `  agentbase ${k}`).join("\n")}`;

/** Two-word commands are matched first (`machines list`), then one-word ones (`claude`). */
export async function run(argv: string[]): Promise<void> {
  const [first = "", second = "", ...rest] = argv;
  if (first === "--version" || first === "-v") return void console.log(version());
  if (first === "" || first === "--help" || first === "-h") return void console.log(usage());
  const pair = commands.get(`${first} ${second}`);
  const command = pair ?? commands.get(first);
  if (!command) throw new CliError(usage());
  await command(pair ? rest : second ? [second, ...rest] : []);
}
