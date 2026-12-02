// The `agentbase` CLI (P4.1). A thin client of the session API: one command table, and each command is a few lines.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { z } from "zod";
import { ConnectionName, DEFAULT_CONNECTION, PROVIDERS } from "../agent-spec/schema.ts";
import { AgentSummary, CLAUDE_TOKEN_BODY, ProviderConnection } from "../storage/entities.ts";
import { ApiError, Sandbox, Subscription, api, SessionRef } from "./api.ts";
import { chat } from "./chat.ts";
import { CliError, readConfig, settings, writeConfig } from "./config.ts";

type Command = (args: string[]) => Promise<void>;

const need = (value: string | undefined, name: string): string => {
  if (value === undefined) throw new CliError(`missing ${name}`);
  return value;
};
const sessionId = (value: string | undefined) => z.uuid({ error: "not a session id" }).parse(need(value, "session id"));
const columns = (cells: (string | number | null)[]) => cells.map((c) => String(c ?? "-").padEnd(26)).join("").trimEnd();

const OPEN = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";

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
      spawn(OPEN, [page.href], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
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

const ApplyOk = z.object({ ok: z.literal(true), created: z.boolean(), agent: z.string(), version: z.number().int(), versionId: z.string() });
const SpecRefused = z.object({ errors: z.array(z.object({ path: z.string(), message: z.string() })) });

async function agentApply([file]: string[]): Promise<void> {
  const yaml = readFileSync(need(file, "file"), "utf8");
  try {
    const r = await api("POST", "/agents", ApplyOk, { body: { yaml } });
    console.log(`${r.agent} version ${r.version} (${r.versionId})${r.created ? "" : ", unchanged"}`);
  } catch (err) {
    if (err instanceof ApiError && err.status === 422) {
      throw new CliError(SpecRefused.parse(err.body).errors.map((e) => `${e.path}: ${e.message}`).join("\n"));
    }
    throw err;
  }
}

async function agentList(): Promise<void> {
  const agents = await api("GET", "/agents", z.array(AgentSummary));
  if (agents.length === 0) console.log("no agents yet: agent apply <file>");
  for (const a of agents) console.log(columns([a.name, `v${a.version}`, a.version_id]));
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
async function providerAdd([provider, name]: string[]): Promise<void> {
  const p = z.enum(PROVIDERS).parse(need(provider, "provider"));
  const key = await hiddenLine(`${p} API key: `);
  const saved = await api("POST", "/providers", ProviderConnection, { body: { provider: p, name, key } });
  console.log(`${saved.provider} connection ${saved.name} saved`);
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

const commands = new Map<string, Command>([
  ["login", login],
  ["logout", logout],
  ["login claude", loginClaude],
  ["login codex", notBuilt("login codex")],
  ["agent apply", agentApply],
  ["agent list", agentList],
  ["sandbox apply", sandboxApply],
  ["sandbox list", sandboxList],
  ["sandbox delete", sandboxDelete],
  ["provider add", providerAdd],
  ["provider list", providerList],
  ["provider remove", providerRemove],
  ["chat", ([target]) => chat(need(target, "agent or session id"))],
  ["stop", stop],
]);

/** Two-word commands are matched first (`agent apply`), then one-word ones (`chat`). */
export async function run(argv: string[]): Promise<void> {
  const [first = "", second = "", ...rest] = argv;
  const pair = commands.get(`${first} ${second}`);
  const command = pair ?? commands.get(first);
  if (!command) throw new CliError(`usage:\n${[...commands.keys()].map((k) => `  agentbase ${k}`).join("\n")}`);
  await command(pair ? rest : second ? [second, ...rest] : []);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  run(process.argv.slice(2)).catch((err: unknown) => {
    console.error(err instanceof z.ZodError ? z.prettifyError(err) : err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
