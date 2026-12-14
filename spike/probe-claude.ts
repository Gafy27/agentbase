// Headless Claude Code probe (P21.1 step 4). Runs `claude -p` in a throwaway directory with an EMPTY config dir and no auth
// variables, so the user's login is neither read nor copied. Output goes to spike/captures/ (gitignored).
// Run:  node <repo>/agentbase/spike/probe-claude.ts
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

const CAPTURES = join(import.meta.dirname, "captures");
const SANDBOX = join(CAPTURES, "claude-sandbox");
const CONFIG = join(CAPTURES, "claude-config");

/** Flags the design depends on. Presence is read from `claude --help` option lines (a line that starts with the flag). */
const Flag = z.enum([
  "-p",
  "--output-format",
  "--input-format",
  "--verbose",
  "--include-partial-messages",
  "--include-hook-events",
  "--permission-mode",
  "--permission-prompt-tool",
  "--permission-prompts",
  "--dangerously-skip-permissions",
  "--allow-dangerously-skip-permissions",
  "--allowedTools",
  "--disallowedTools",
  "--settings",
]);

/** Every stream-json line is an object with a `type`; the rest is recorded as keys, not validated. */
const StreamLine = z.object({ type: z.string(), subtype: z.string().optional() }).passthrough();

const help = spawnSync("claude", ["--help"], { encoding: "utf8" }).stdout;
const version = spawnSync("claude", ["--version"], { encoding: "utf8" }).stdout.trim();
const flags = Object.fromEntries(
  Flag.options.map((flag) => [flag, new RegExp(`^\\s+${flag.replace(/[-]/g, "\\-")}(\\s|,|$)`, "m").test(help)]),
);

rmSync(SANDBOX, { recursive: true, force: true });
rmSync(CONFIG, { recursive: true, force: true });
mkdirSync(SANDBOX, { recursive: true });
mkdirSync(CONFIG, { recursive: true });
writeFileSync(join(CAPTURES, "claude-help.txt"), help);

// No credentials: the child gets a fresh config dir and the auth variables are removed.
const env = { ...process.env, CLAUDE_CONFIG_DIR: CONFIG };
for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]) delete env[key];

const run = spawnSync(
  "claude",
  ["-p", "Reply with the word ok.", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--include-hook-events"],
  { cwd: SANDBOX, env, encoding: "utf8", timeout: 60_000 },
);

const lines = (run.stdout ?? "").split("\n").filter((line) => line.trim());
const rawPath = join(CAPTURES, "claude-stream.jsonl");
writeFileSync(rawPath, lines.map((l) => l + "\n").join(""));
writeFileSync(join(CAPTURES, "claude-stderr.txt"), run.stderr ?? "");

const shapes = new Map<string, { type: string; subtype?: string; keys: string[]; count: number }>();
const unparsed: string[] = [];
for (const line of lines) {
  let json: unknown;
  try {
    json = JSON.parse(line);
  } catch {
    unparsed.push(line);
    continue;
  }
  const parsed = StreamLine.safeParse(json);
  if (!parsed.success) {
    unparsed.push(line);
    continue;
  }
  const { type, subtype } = parsed.data;
  const key = `${type}/${subtype ?? ""}`;
  const entry = shapes.get(key) ?? { type, subtype, keys: Object.keys(parsed.data).sort(), count: 0 };
  entry.count++;
  shapes.set(key, entry);
}

const summary = {
  claudeVersion: version,
  flags,
  exitCode: run.status,
  signal: run.signal,
  timedOut: run.error?.name === "ETIMEDOUT",
  streamShapes: [...shapes.values()],
  unparsedLines: unparsed,
  stderrHead: (run.stderr ?? "").slice(0, 400),
};
writeFileSync(join(CAPTURES, "claude-summary.json"), JSON.stringify(summary, null, 2));
appendFileSync(join(CAPTURES, "probe.log"), `${new Date().toISOString()} exit=${run.status} lines=${lines.length}\n`);
console.log(JSON.stringify(summary, null, 2));
