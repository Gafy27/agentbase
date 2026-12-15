// The release check (P6.1 D8). After a tag is published, it starts one sandbox per provider from the image the service would
// use, runs the probes below, and destroys the sandbox. It sends no model request and uses no model key. Run it by hand:
//   npm run release-check
// It asks for each provider's key on the terminal, hidden; no environment variable is read. The worker itself
// reads no key from the environment (P8.1 D5); this operator check is the one place that does. It prints the image name each
// provider needs: E2B and Daytona have it published by hand under that name; the providers that build it from the recipe's RUN steps
// (InstaBox, Freestyle, Agent37, boxd, Boat) build it here if it is missing.

import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { DEFAULT_TIMEOUT_MINUTES, KeyedProvider, type SandboxRecord } from "./record.ts";
import { Config } from "../config.ts";
import { AGENT_LIST } from "../agents/registry.ts";
import { imageName, rootExec, type Driver } from "./adapter.ts";
import { driverFor } from "./index.ts";
import { loadRecipe, Tool } from "./provision.ts";

/** Not a machine id, so a listing of machines never picks up the check's sandbox (adapter.ts list). */
export const CHECK_TAG = "release-check";

/** What the image must leave on the path: the recipe's installs (image/Dockerfile) and the adapter's shell lines. */
const ImageTool = z.enum([...Tool.options, "setsid", "ps", "tail", "head", "base64"]);
/** Files a saved sign-in leaves in the image: the harness CLIs' credentials and gh's hosts file (Linux paths; B-39). */
const SignInFile = z.enum(["$HOME/.config/gh/hosts.yml", ...AGENT_LIST.map((a) => `$HOME/.${a.binary}/${a.login.file}`)] as [string, ...string[]]);

interface Probe {
  check: string;
  /** One provider call: a shell command run in the sandbox. */
  command: string;
  /** The stdout that passes. Without it, the probe passes when its command exits 0. */
  expect?: string;
  /** Run as root, the way an ADE's system steps run (adapter.ts rootExec). */
  root?: true;
}

const PROBES: Probe[] = [
  {
    check: "tools on the path",
    command: `for t in ${ImageTool.options.join(" ")}; do command -v "$t" >/dev/null || echo "missing $t"; done`,
    expect: "",
  },
  { check: "harness versions", command: AGENT_LIST.map((a) => `${a.binary} --version`).join(" && ") },
  {
    check: "adapter shell",
    command: "setsid true && ps -o stat= -p $$ >/dev/null && printf ok | base64 -w0 | base64 -d",
    expect: "ok",
  },
  // An ADE's install writes under /opt and /usr/local and drives systemd as root (src/ades/core.ts): the provider's root exec, or sudo.
  { check: "root steps", command: 'test "$(id -u)" = 0 && echo root', expect: "root", root: true },
  {
    check: "no saved sign-in",
    command: `for f in ${SignInFile.options.join(" ")}; do test -e "$f" && echo "saved: $f"; done; true`,
    expect: "",
  },
];

interface Finding {
  check: string;
  ok: boolean;
  detail: string;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * Creates one sandbox, runs every probe in it, and destroys it. A probe that fails is recorded and the rest still run.
 * A failed create throws, and a failed destroy throws after the probes ran.
 */
export async function checkProvider(driver: Driver, spec: SandboxRecord): Promise<Finding[]> {
  const id = await driver.create(spec, CHECK_TAG);
  try {
    const findings: Finding[] = [];
    const asRoot = rootExec(driver);
    for (const { check, command, expect, root } of PROBES) {
      try {
        const out = (await (root ? asRoot : driver.exec)(id, command)).trim();
        findings.push({ check, ok: expect === undefined || out === expect, detail: out || "(no output)" });
      } catch (err) {
        findings.push({ check, ok: false, detail: errorText(err) });
      }
    }
    return findings;
  } finally {
    await driver.destroy(id);
  }
}

/** Asks a question on the terminal and reads the answer without echoing it. */
function hiddenAnswer(question: string): Promise<string> {
  return new Promise((done) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const write = (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput;
    (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (s) => { if (s.includes(question)) write.call(rl, s); };
    rl.question(question, (answer) => { rl.close(); process.stdout.write("\n"); done(answer.trim()); });
  });
}

async function main(): Promise<number> {
  const cfg = Config.parse({});
  const recipe = loadRecipe();
  // Keys are typed in, hidden, one per provider named on the command line: no environment variables are read.
  const named = process.argv.slice(2).map((p) => KeyedProvider.parse(p));
  if (named.length === 0) {
    console.error(`usage: release-check <${KeyedProvider.options.join("|")}>...   (the key is asked for, hidden)`);
    return 1;
  }
  const keys: { provider: (typeof named)[number]; key: string }[] = [];
  for (const provider of named) keys.push({ provider, key: await hiddenAnswer(`${provider} API key: `) });
  let failed = 0;
  for (const { provider, key } of keys) {
    const spec: SandboxRecord = { provider, cpu: null, memory_gib: null, timeout_minutes: DEFAULT_TIMEOUT_MINUTES, image: null, connection: null };
    console.log(`${provider}: ${imageName(spec, recipe.image)}`);
    const driver = driverFor(provider, cfg, key, recipe.image);
    const findings = await (async () => {
      if (driver.buildImage && !(await driver.hasImage(recipe.image))) await driver.buildImage(recipe.image, recipe.steps, console.log);
      return checkProvider(driver, spec);
    })().catch((err): Finding[] => [{ check: "sandbox", ok: false, detail: errorText(err) }]);
    for (const f of findings) {
      console.log(`  ${f.ok ? "ok  " : "FAIL"} ${f.check}: ${f.detail}`);
      if (!f.ok) failed++;
    }
  }
  console.log(failed === 0 ? "release check passed" : `release check failed: ${failed} check(s)`);
  return failed === 0 ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await main();
