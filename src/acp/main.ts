// `agentbase acp --machine <name> [--client <id>] [--permissions ask|edits|all]` (P21.2): an ACP agent on stdio. The client starts it as a
// subprocess. stdout carries only JSON-RPC; logs go to stderr and to a file in the data folder. `--check` prints the machine's state and each
// failure that would stop a session starting, and sends no ACP traffic (P21.5).

import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { settings } from "../cli/config.ts";
import { SandboxId } from "../sandbox/record.ts";
import { createAdapter } from "./core/adapter.ts";
import { createRpc } from "./core/rpc.ts";
import { PermissionMode } from "../agent/approvals.ts";
import { check } from "./check.ts";
import { httpAgentServer } from "./http.ts";
import { adapterSettings } from "./profiles/profile.ts";
import { DEFAULT_PROFILE, ProfileId, profileOf } from "./profiles/index.ts";

/** Flags with no value: their presence is the value. */
const SWITCHES = new Set(["--check"]);

const Flags = z.strictObject({
  "--machine": SandboxId,
  "--client": ProfileId.default(DEFAULT_PROFILE),
  "--permissions": PermissionMode.optional(),
  "--cwd": z.string().min(1).optional(),
  "--check": z.boolean().default(false),
});

/** The `--flag value` pairs of argv as an object, so zod reads every flag in one place. */
const pairs = (args: string[]): Record<string, string | boolean | undefined> => {
  const out: Record<string, string | boolean | undefined> = {};
  args.forEach((arg, i) => {
    if (SWITCHES.has(arg)) out[arg] = true;
    else if (arg.startsWith("--")) out[arg] = args[i + 1];
  });
  return out;
};

const version = z.object({ version: z.string() }).parse(JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"))).version;

export async function acp(args: string[]): Promise<void> {
  const flags = Flags.parse(pairs(args));
  const machine = flags["--machine"];
  if (flags["--check"]) {
    process.exitCode = await check(machine, process.cwd());
    return;
  }
  const { config, url, token } = settings();

  const logFile = join(config.dataDir, "logs", `acp-${machine}.log`);
  mkdirSync(dirname(logFile), { recursive: true, mode: 0o700 });
  const log = (line: string) => {
    const text = `${new Date().toISOString()} ${line}\n`;
    process.stderr.write(text);
    appendFileSync(logFile, text, { mode: 0o600 });
  };

  const rpc = createRpc({ input: process.stdin, output: process.stdout, log });
  const adapter = createAdapter({
    server: httpAgentServer({ url, token, machine }),
    reconnect: {
      firstMs: config.timeouts.streamReconnectMs, maxMs: config.timeouts.streamReconnectMaxMs,
      growth: config.timeouts.streamReconnectGrowth, attempts: config.timeouts.streamReconnectAttempts,
    },
    machine,
    fallbackCwd: flags["--cwd"],
    ...adapterSettings(profileOf(flags["--client"]), flags["--permissions"]),
    version,
    log,
    notify: rpc.notify,
    request: rpc.request,
  });
  await rpc.listen(adapter.handlers);
}
