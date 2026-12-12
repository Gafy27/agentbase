// The `agentbase` CLI (P4.1). A thin client of the session API: one command table, and each command is a few lines.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { parse } from "yaml";
import { z } from "zod";
import { HARNESSES } from "../harness/spec.ts";
import { ConnectionName, DEFAULT_CONNECTION, PROVIDERS } from "../sandbox/record.ts";
import { AuditView, BotView, CLAUDE_TOKEN_BODY, Email, KeyView, MemberView, ModelKeyView, ModelView, ProviderConnection, Role, ToolConnectionView } from "../storage/entities.ts";
import { ModelProvider } from "../credentials/credentials.ts";
import { ApiError, KeyCreated, MemberAdded, Me, OrgRef, Sandbox, Subscription, api, SessionRef } from "./api.ts";
import { serveDevice } from "./daemon.ts";
import { chat, parseChat } from "./chat.ts";
import { CliError, readConfig, settings, writeConfig } from "./config.ts";

type Command = (args: string[]) => Promise<void>;

const need = (value: string | undefined, name: string): string => {
  if (value === undefined) throw new CliError(`missing ${name}`);
  return value;
};
const sessionId = (value: string | undefined) => z.uuid({ error: "not a session id" }).parse(need(value, "session id"));
const columns = (cells: (string | number | null)[]) => cells.map((c) => String(c ?? "-").padEnd(26)).join("").trimEnd();

const OPEN = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
/** Opens a page in the browser. Best effort: when no browser opens, the address was already printed. */
const openPage = (url: string) => spawn(OPEN, [url], { stdio: "ignore", detached: true }).on("error", () => {}).unref();

/** P1.4 D5: a loopback listener takes the one-time code from the browser; the code is exchanged for a CLI token and saved. */
async function login(): Promise<void> {
  const { url } = settings();
  const state = randomBytes(16).toString("base64url");
  const code = await new Promise<string>((resolve, reject) => {
    const listener = createServer((req, res) => {
      const reply = new URL(req.url ?? "/", "http://127.0.0.1");
      if (reply.pathname !== "/callback") return void res.writeHead(404).end();
      const received = reply.searchParams.get("code");
      listener.close();
      if (received === null || reply.searchParams.get("state") !== state) {
        res.end("Sign-in did not complete. Run login again.");
        return reject(new CliError("the sign-in reply did not match this login; run login again"));
      }
      res.end("Signed in. You can close this tab.");
      resolve(received);
    });
    listener.listen(0, "127.0.0.1", () => {
      const { port } = listener.address() as AddressInfo;
      const page = new URL("/login", url);
      page.searchParams.set("redirect", `http://127.0.0.1:${port}/callback`);
      page.searchParams.set("state", state);
      console.log(`Opening ${page.href}`);
      openPage(page.href);
    });
  });
  const { token } = await api("POST", "/token", z.object({ token: z.string().min(1) }), { body: { code } });
  writeConfig({ ...readConfig(), url, token });
  console.log("signed in");
}

async function logout(): Promise<void> {
  const file = readConfig();
  if (!file.token) {
    console.log("not signed in");
    return;
  }
  await api("POST", "/logout", z.unknown(), { token: file.token }); // the token stays on disk if the revoke fails
  writeConfig({ ...file, token: undefined });
  console.log("signed out");
}

/** P17.1 D5: a bot's harness and model are both flags, both required. The service checks the model runs on the harness. */
const BotFlags = z.strictObject({ harness: z.enum(HARNESSES), model: z.string().min(1) });
const BOT_USAGE = "--harness <claude-code|codex> --model <model id>";

/** The harness and model flags of `bot create` and `bot edit`. The shape is checked here; the service checks the pairing (P17.1 D5). */
function botFlags(args: string[]): z.infer<typeof BotFlags> {
  const value = (flag: string) => (args.indexOf(flag) === -1 ? undefined : args[args.indexOf(flag) + 1]);
  const parsed = BotFlags.safeParse({ harness: value("--harness"), model: value("--model") });
  if (!parsed.success) throw new CliError(`a bot needs ${BOT_USAGE}`);
  return parsed.data;
}

/** P17.1 D1: a bot from a name, a harness and a model. There are no instructions and no file. */
async function botCreate([name, ...rest]: string[]): Promise<void> {
  const bot = await api("POST", "/bots", BotView, { body: { name: need(name, "bot name"), ...botFlags(rest) } });
  console.log(`${bot.name} is a ${bot.harness} bot on ${bot.model}: agentbase chat ${bot.name}`);
}

async function botList(): Promise<void> {
  const bots = await api("GET", "/bots", z.array(BotView));
  if (bots.length === 0) console.log(`no bots yet: bot create <name> ${BOT_USAGE}`);
  for (const b of bots) console.log(columns([b.name, b.harness, b.model, b.session_id ? "chat started" : "no chat yet"]));
}

/** P17.1 D1, D5: changes a bot's harness and model. Its open chat uses the new one from its next turn (G3). */
async function botEdit([name, ...rest]: string[]): Promise<void> {
  const bot = await api("PATCH", `/bots/${encodeURIComponent(need(name, "bot name"))}`, BotView, { body: botFlags(rest) });
  console.log(`${bot.name} is now a ${bot.harness} bot on ${bot.model}`);
}

/** Sizes are checked by the server, which owns the provider rules (P1.1 D7). The CLI checks only the shape. */
const SandboxFile = z.strictObject({
  id: z.string().min(1),
  provider: z.enum(PROVIDERS),
  cpu: z.number().int().positive().optional(),
  memory_gib: z.number().int().positive().optional(),
  timeout_minutes: z.number().int().positive().optional(),
  image: z.string().min(1).optional(),
  connection: ConnectionName.optional(),
});

async function sandboxApply([file]: string[]): Promise<void> {
  const spec = SandboxFile.parse(parse(readFileSync(need(file, "file"), "utf8")));
  const s = await api("POST", "/sandboxes", Sandbox, { body: spec });
  console.log(columns([s.id, s.provider, s.state ?? "not started"]));
}

async function sandboxList(): Promise<void> {
  const rows = await api("GET", "/sandboxes", z.array(Sandbox));
  if (rows.length === 0) console.log("no sandboxes yet: sandbox apply <file>");
  for (const s of rows) console.log(columns([s.id, s.provider, s.state ?? "not started", `${s.active_sessions} active`]));
}

async function sandboxDelete([id]: string[]): Promise<void> {
  await api("DELETE", `/sandboxes/${encodeURIComponent(need(id, "sandbox id"))}`, z.unknown());
  console.log(`deleted ${id}`);
}

/**
 * P8.1 D2: reads one line with echo off. It needs a terminal, so the key never comes from a flag, an argument or a pipe that
 * a shell history or a process list could keep.
 */
function hiddenLine(question: string): Promise<string> {
  if (!process.stdin.isTTY) throw new CliError("provider add needs a terminal, so the key is entered hidden");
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
/** P16.1 D2: a device's token is shown here once, with the command that runs its daemon on the computer. */
const DeviceAdded = ProviderConnection.extend({ token: z.string() });

async function providerAdd([provider, name]: string[]): Promise<void> {
  const p = z.enum(PROVIDERS).parse(need(provider, "provider"));
  if (p === "device") {
    const added = await api("POST", "/providers", DeviceAdded, { body: { provider: p, name } });
    console.log(`device ${added.name} saved. Its token is shown once:\n${added.token}`);
    console.log(`on that computer, run: agentbase daemon --token ${added.token}`);
    return;
  }
  const key = await hiddenLine(`${p} API key: `);
  const saved = await api("POST", "/providers", ProviderConnection, { body: { provider: p, name, key } });
  console.log(`${saved.provider} connection ${saved.name} saved`);
}

/** P16.1 D3: runs on the computer that is a device. The token comes from --token or AGENTBASE_DEVICE_TOKEN. */
async function daemon(args: string[]): Promise<void> {
  const env = z.object({ AGENTBASE_DEVICE_TOKEN: z.string().min(1).optional() }).parse(process.env);
  const token = need(flag(args, "--token") ?? env.AGENTBASE_DEVICE_TOKEN, "device token: --token or AGENTBASE_DEVICE_TOKEN");
  const { url } = settings();
  console.log(`device daemon serving ${url}`);
  await serveDevice(url, token);
}

async function providerList(): Promise<void> {
  const rows = await api("GET", "/providers", z.array(ProviderConnection));
  if (rows.length === 0) console.log("no provider connections yet: provider add <provider>");
  for (const r of rows) console.log(columns([r.provider, r.name, r.updated_at]));
}

async function providerRemove([provider, name]: string[]): Promise<void> {
  const p = z.enum(PROVIDERS).parse(need(provider, "provider"));
  const connection = name ?? DEFAULT_CONNECTION;
  await api("DELETE", `/providers/${p}?name=${encodeURIComponent(connection)}`, z.unknown());
  console.log(`removed ${p} connection ${connection}`);
}

/** P9.1 D6: adds a person by email. They join at once if they have an account, or when they sign up with that email. */
async function memberAdd([email, role = "member"]: string[]): Promise<void> {
  const added = await api("POST", "/members", MemberAdded, { body: { email: Email.parse(need(email, "email")), role: Role.parse(role) } });
  console.log(added.status === "added" ? `${added.email} is now a ${role}` : `${added.email} will join as a ${role} when they sign up with that email`);
}

async function memberList(): Promise<void> {
  for (const m of await api("GET", "/members", z.array(MemberView))) console.log(columns([m.email, m.role, m.user_id]));
}

async function memberRole([user, role]: string[]): Promise<void> {
  await api("PATCH", `/members/${z.uuid().parse(need(user, "user id"))}`, z.unknown(), { body: { role: Role.parse(need(role, "role")) } });
  console.log(`role set to ${role}`);
}

async function memberRemove([user]: string[]): Promise<void> {
  await api("DELETE", `/members/${z.uuid().parse(need(user, "user id"))}`, z.unknown());
  console.log("member removed");
}

async function memberLeave(): Promise<void> {
  await api("DELETE", `/members/${(await api("GET", "/me", Me)).user}`, z.unknown());
  console.log("you left the org");
}

async function orgList(): Promise<void> {
  for (const o of await api("GET", "/orgs", z.array(OrgRef))) console.log(columns([o.name, o.role, o.org_id]));
}

async function orgCreate([name]: string[]): Promise<void> {
  const org = await api("POST", "/orgs", z.object({ id: z.uuid() }), { body: { name: need(name, "org name") } });
  console.log(`org ${org.id} created; org switch ${org.id} to work in it`);
}

async function orgSwitch([org]: string[]): Promise<void> {
  await api("POST", `/orgs/${z.uuid().parse(need(org, "org id"))}/switch`, z.unknown());
  console.log(`now working in ${org}`);
}

/** P9.1 D4: a key acts as you, in this org, and expires. It is shown once. */
async function keyCreate([days]: string[]): Promise<void> {
  const made = await api("POST", "/keys", KeyCreated, { body: days ? { expires_in_days: Number(days) } : {} });
  console.log(`key ${made.id} expires ${made.expires_at}\n${made.key}\nThe key is shown once; only its hash is stored.`);
}

async function keyList(): Promise<void> {
  for (const k of await api("GET", "/keys", z.array(KeyView))) console.log(columns([k.id, k.prefix, k.expires_at, k.revoked_at ? "revoked" : "active"]));
}

async function keyRevoke([id]: string[]): Promise<void> {
  await api("DELETE", `/keys/${z.uuid().parse(need(id, "key id"))}`, z.unknown());
  console.log("key revoked");
}

/** P9.1 D3: the org's own model key, used when a sender has no subscription. Entered hidden, like a provider key. */
async function modelKeyAdd([provider]: string[]): Promise<void> {
  const p = ModelProvider.parse(need(provider, "provider"));
  await api("POST", "/model-keys", ModelKeyView, { body: { provider: p, key: await hiddenLine(`${p} API key: `) } });
  console.log(`${p} org key saved`);
}

async function modelKeyList(): Promise<void> {
  for (const k of await api("GET", "/model-keys", z.array(ModelKeyView))) console.log(columns([k.provider, k.updated_at]));
}

async function modelKeyRemove([provider]: string[]): Promise<void> {
  await api("DELETE", `/model-keys/${ModelProvider.parse(need(provider, "provider"))}`, z.unknown());
  console.log(`${provider} org key removed`);
}

// --- Connections (P12.1 D5, D12; P15.2 D10). A connector that takes a key reads it hidden; a device connector shows a code, then the choice
// the service offers. Which connectors exist, and how each connects, is the service's answer (GET /connectors), not a list here. ---

const ConnectorList = z.array(z.object({
  name: z.string(), connect: z.enum(["secret", "device", "upstream"]),
  fields: z.array(z.object({ name: z.string(), label: z.string(), secret: z.boolean().default(false) })).optional(),
}));
const KeySaved = z.object({ id: z.uuid(), connector: z.string(), scope: z.enum(["personal", "org"]) });
const ToolSaved = z.object({ id: z.uuid(), connector: z.string(), scope: z.enum(["personal", "org"]), account: z.string(), access: z.string(), host: z.string().nullish() });
const Started = z.object({ id: z.uuid(), user_code: z.string(), verification_uri: z.string(), interval: z.number().int(), install_url: z.string().optional() });
const Choices = z.array(z.object({ id: z.number().int(), name: z.string(), items: z.array(z.object({ id: z.number().int(), name: z.string() })) }));
const Poll = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending") }),
  z.object({ status: z.literal("ready"), note: z.string().nullable(), access: z.array(z.string()).min(1), options: Choices }),
]);
const POLL_MS = 5_000;

/** A flag's value, as in `--account acme`, or undefined. */
const flag = (args: string[], name: string) => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] : undefined; };
const scopeOf = (args: string[]) => (args.includes("--org") ? "org" : "personal");

/** `connect <connector>`: a key is typed once, or a device flow runs. The connector's kind comes from the service. */
async function connect(args: string[]): Promise<void> {
  const name = need(args[0], "connector");
  const kind = (await api("GET", "/connectors", ConnectorList)).find((c) => c.name === name)?.connect;
  if (!kind) throw new CliError(`no connector named ${name}: connect list shows the connections`);
  const scope = scopeOf(args);
  if (kind === "secret") {
    const key = await hiddenLine(`${name} API key: `);
    const saved = await api("POST", "/connections", KeySaved, { body: { connector: name, scope, key } });
    console.log(`${name} connection saved (${saved.scope})`);
    return;
  }
  if (kind === "upstream") return connectUpstream(name, scope, (await api("GET", "/connectors", ConnectorList)).find((c) => c.name === name)?.fields ?? []);
  await connectDevice(name, scope);
}

/**
 * P15.1 D8: an address and its header are typed here, one field at a time, as the service lists them. A secret field is typed hidden, as a
 * key is, so it never comes from a flag, an argument or a pipe.
 */
async function connectUpstream(name: string, scope: string, fields: { name: string; label: string; secret: boolean }[]): Promise<void> {
  if (!process.stdin.isTTY) throw new CliError(`connect ${name} needs a terminal, so the secret fields are entered hidden`);
  const values: Record<string, string> = {};
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (const field of fields.filter((f) => !f.secret)) values[field.name] = (await rl.question(`${field.label}: `)).trim();
  } finally {
    rl.close();
  }
  for (const field of fields.filter((f) => f.secret)) values[field.name] = await hiddenLine(`${field.label}: `);
  const saved = await api("POST", "/connections", ToolSaved, { body: { connector: name, scope, ...values } });
  console.log(`${name} connection ${saved.account} saved (${saved.scope}${saved.host ? `, ${saved.host}` : ""})`);
}

/** The code is shown here; the person authorizes at the service, then picks what the connection covers and at what access. */
async function connectDevice(name: string, scope: string): Promise<void> {
  const started = await api("POST", `/connect/${name}`, Started, { body: { scope } });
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
    console.log(`${name} connection for ${saved.account} saved (${saved.scope}, ${saved.access}, ${items.length} items)`);
  } finally {
    rl.close();
  }
}

async function connectList(): Promise<void> {
  const rows = await api("GET", "/connections", z.array(ToolConnectionView));
  if (rows.length === 0) console.log("no connections yet: connect <connector>");
  // A connection to a server shows its host; a GitHub connection shows its access and repository count (P15.1 D8).
  for (const r of rows) console.log(columns([r.connector, r.scope, r.account || "-", ...(r.host ? [r.host] : [r.access, `${r.repository_count} repos`]), r.broken ? `broken: ${r.broken}` : "ok"]));
}

async function disconnect(args: string[]): Promise<void> {
  const connector = need(args[0], "connector");
  const scope = scopeOf(args);
  const account = flag(args, "--account");
  const rows = (await api("GET", "/connections", z.array(ToolConnectionView)))
    .filter((r) => r.connector === connector && r.scope === scope && (account === undefined || r.account === account));
  if (rows.length !== 1) throw new CliError(rows.length === 0 ? `no ${scope} ${connector} connection` : `several ${scope} ${connector} connections: name one with --account`);
  await api("DELETE", `/connections/${rows[0]!.id}`, z.unknown());
  console.log(`removed ${scope} ${connector} connection`);
}

async function auditList(): Promise<void> {
  for (const a of await api("GET", "/audit", z.array(AuditView))) console.log(columns([a.created_at, a.action, a.target]));
}

async function stop([id]: string[]): Promise<void> {
  const s = await api("POST", `/sessions/${sessionId(id)}/stop`, SessionRef);
  console.log(`session ${s.id} ${s.status}`);
}

/** Not built yet: login codex needs the ChatGPT login flow and a Codex credential mapping (P3.3 D3, Q14). */
const notBuilt = (name: string): Command => async () => {
  throw new CliError(`${name} is not built yet (P3.3 Q14)`);
};

/**
 * P3.3 D2, owner-only (Q14 option A): runs Claude Code's own setup-token, which opens its browser sign-in and prints a token,
 * then sends that token. The output is shown with the token replaced, so it never reaches the terminal or a log.
 * UNVERIFIED: the output format and the browser flow are checked by the first real run, not by tests.
 */
function setupToken(): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("claude", ["setup-token"], { stdio: ["inherit", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      out += text;
      process.stdout.write(text.replace(new RegExp(CLAUDE_TOKEN_BODY, "g"), "[token]"));
    });
    child.on("error", (err) => reject(new CliError(
      (err as NodeJS.ErrnoException).code === "ENOENT" ? "Claude Code is not installed: install it, then run login claude again" : err.message)));
    child.on("close", (code) => {
      const token = out.match(new RegExp(CLAUDE_TOKEN_BODY))?.[0];
      if (code === 0 && token) resolve(token);
      else reject(new CliError("claude setup-token did not finish with a token"));
    });
  });
}

async function loginClaude(): Promise<void> {
  const token = await setupToken();
  const saved = await api("POST", "/subscriptions", Subscription, { body: { provider: "anthropic", token } });
  console.log(`claude subscription connected; expected to last until ${saved.expires_at}`);
}

/** P13.1 D3: `chat` opens the chat, and `chat` alone shows the session picker. `--plain` keeps the line reader (D1). */
const chatCommand = (args: string[]) => {
  const { start, ...options } = parseChat(args);
  return chat(start, { ...options, plain: args.includes("--plain") });
};

/** P14.1 D11: the enabled models and the one a session gets by default. */
async function modelsList(): Promise<void> {
  for (const m of await api("GET", "/models", z.array(ModelView))) console.log(columns([m.id, m.harness, m.default ? "default" : ""]));
}

/** P14.1 D3: shows the org's default provider, sets it, or clears it with --clear. An owner or admin sets it. */
async function defaultProviderCommand([arg]: string[]): Promise<void> {
  const Default = z.object({ provider: z.enum(PROVIDERS).nullable() });
  if (arg === undefined) {
    const { provider } = await api("GET", "/default-provider", Default);
    console.log(provider ?? "no default provider: default-provider <provider>");
    return;
  }
  const provider = arg === "--clear" ? null : z.enum(PROVIDERS).parse(arg);
  await api("PUT", "/default-provider", z.unknown(), { body: { provider } });
  console.log(provider === null ? "default provider cleared" : `default provider is ${provider}`);
}

const commands = new Map<string, Command>([
  ["login", login],
  ["logout", logout],
  ["login claude", loginClaude],
  ["login codex", notBuilt("login codex")],
  ["bot create", botCreate],
  ["bot list", botList],
  ["bot edit", botEdit],
  ["models", modelsList],
  ["default-provider", defaultProviderCommand],
  ["sandbox apply", sandboxApply],
  ["sandbox list", sandboxList],
  ["sandbox delete", sandboxDelete],
  ["provider add", providerAdd],
  ["provider list", providerList],
  ["provider remove", providerRemove],
  ["daemon", daemon],
  ["member add", memberAdd],
  ["member list", memberList],
  ["member role", memberRole],
  ["member remove", memberRemove],
  ["member leave", memberLeave],
  ["org list", orgList],
  ["org create", orgCreate],
  ["org switch", orgSwitch],
  ["key create", keyCreate],
  ["key list", keyList],
  ["key revoke", keyRevoke],
  ["model-key add", modelKeyAdd],
  ["model-key list", modelKeyList],
  ["model-key remove", modelKeyRemove],
  ["connect", connect],
  ["connect list", connectList],
  ["disconnect", disconnect],
  ["audit", auditList],
  ["chat", chatCommand],
  ["stop", stop],
]);

const PackageFile = z.object({ version: z.string() });
/** The package's version, from its own package.json (the published one, or the repository's when run from source). */
const version = () => PackageFile.parse(JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"))).version;

const usage = () => `usage:\n${[...commands.keys()].map((k) => `  agentbase ${k}`).join("\n")}`;

/** Two-word commands are matched first (`agent apply`), then one-word ones (`chat`). */
export async function run(argv: string[]): Promise<void> {
  const [first = "", second = "", ...rest] = argv;
  if (first === "--version" || first === "-v") return void console.log(version());
  if (first === "" || first === "--help" || first === "-h") return void console.log(usage());
  const pair = commands.get(`${first} ${second}`);
  const command = pair ?? commands.get(first);
  if (!command) throw new CliError(usage());
  await command(pair ? rest : second ? [second, ...rest] : []);
}
