// The release check. After a tag is published, it starts one sandbox per provider from the image the service would
// use, runs the probes below, and destroys the sandbox. It sends no model request and uses no model key. Run it by hand:
//   npm run release-check
// It asks for each provider's key on the terminal, hidden; no environment variable is read. It prints the image name each
// provider needs and builds it on the account if it is missing.

import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { defaultIdleMinutes, KeyedProvider, type SandboxRecord } from "./record.ts";
import { Config } from "../config.ts";
import { AGENT_LIST } from "../agents/registry.ts";
import { PAIR_ADES } from "../ades/registry.ts";
import { settingsOf } from "../ades/core.ts";
import { imageName, rootExec, type Driver } from "./adapter.ts";
import { composeKey, driverFor, sandboxNamed } from "./index.ts";
import { loadRecipe, Tool } from "./provision.ts";
import { waitFor } from "./wait.ts";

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

/**
 * A published port, checked end to end: a stand-in service runs behind it with the paired app's preload, and a request signed the way the desktop
 * app signs one must reach it as the published address (the host and scheme a DPoP proof is checked against). The finding names the
 * headers the provider's edge sent, so a provider that forwards the host some new way shows up here, not as a failed pairing.
 */
export interface PublishedCheck {
  /** The port to publish: the one the paired app serves on. */
  port: number;
  /** The preload the paired app runs with, which reads the published address (src/ades/core.ts). */
  preload: string;
  timeoutMs: number;
  pollMs: number;
}

const ECHO = readFileSync(new URL("./release-check/echo-server.cjs", import.meta.url), "utf8");
const b64 = (s: string) => Buffer.from(s).toString("base64");

const Echo = z.object({ sent: z.record(z.string(), z.string()).nullable(), host: z.string().nullable(), proto: z.string().nullable() });

/** A proof shaped like the desktop app's, for its htu claim: the stand-in does not verify it, and nothing is signed. */
function proofFor(url: string): string {
  const part = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${part({ typ: "dpop+jwt", alg: "ES256" })}.${part({ htm: "GET", htu: url, iat: Math.floor(Date.now() / 1000), jti: "release-check" })}.release-check`;
}

async function checkPublished(driver: Driver, id: string, published: PublishedCheck): Promise<Finding> {
  const check = "published port";
  if (!driver.publishPort) return { check, ok: true, detail: "this provider publishes no ports" };
  const dir = (
    await driver.exec(
      id,
      [
        "d=$(mktemp -d)",
        `printf %s '${b64(published.preload)}' | base64 -d > "$d/forwarded-host.cjs"`,
        `printf %s '${b64(ECHO)}' | base64 -d > "$d/echo-server.cjs"`,
        `AGENTBASE_PUBLIC_URL_FILE="$d/public-url" NODE_OPTIONS="--require=$d/forwarded-host.cjs" setsid nohup node "$d/echo-server.cjs" ${published.port} > "$d/log" 2>&1 < /dev/null &`,
        'echo "$d"',
      ].join("\n"),
    )
  ).trim();
  const url = new URL((await driver.publishPort(id, published.port)).url);
  if (url.href.includes("'")) return { check, ok: false, detail: `the provider gave the address ${url.href}, which is not a plain URL` };
  await driver.exec(id, `printf '%s\\n' '${url.href}' > "${dir}/public-url".new && mv -f "${dir}/public-url".new "${dir}/public-url"`);
  const target = new URL("/agentbase-release-check", url).href;
  let last = "no answer";
  const seen = await waitFor(
    `${target} to answer`,
    async () => {
      try {
        const res = await fetch(target, { headers: { dpop: proofFor(target) }, signal: AbortSignal.timeout(published.pollMs * 4) });
        const body = Echo.safeParse(JSON.parse(await res.text()));
        if (body.success && body.data.sent !== null) return body.data;
        last = `HTTP ${res.status}`;
      } catch (err) {
        last = errorText(err);
      }
      return undefined;
    },
    { timeoutMs: published.timeoutMs, pollMs: published.pollMs },
  ).catch(async (err: unknown) => {
    const log = await driver.exec(id, `tail -c 400 "${dir}/log"`).catch(() => "");
    throw new Error(`${errorText(err)} (last: ${last})${log.trim() ? `; the service said: ${log.trim()}` : ""}`);
  });
  const edge = Object.entries(seen.sent ?? {}).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(" ");
  const proto = url.protocol.slice(0, -1);
  const ok = seen.host === url.host && seen.proto === proto;
  return {
    check,
    ok,
    detail: ok ? `${url.origin} reaches the service as itself (the edge sent ${edge})` : `${url.origin} reaches the service as ${seen.proto ?? "http"}://${seen.host} (the edge sent ${edge})`,
  };
}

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
export async function checkProvider(driver: Driver, spec: SandboxRecord, published?: PublishedCheck): Promise<Finding[]> {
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
    if (published) findings.push(await checkPublished(driver, id, published).catch((err): Finding => ({ check: "published port", ok: false, detail: errorText(err) })));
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

/** The paired app whose published port is checked: the first with a preload, which a DPoP proof is checked against (src/ades/core.ts). */
const app = PAIR_ADES.find((a) => a.preload !== undefined)!;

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
  for (const provider of named) {
    // A key with parts (Vercel's team, project and token) is asked one part at a time, every part hidden, and joined as the service joins it.
    const fields = sandboxNamed(provider).keyFields;
    if (!fields) keys.push({ provider, key: await hiddenAnswer(`${provider} API key: `) });
    else {
      const values: Record<string, string> = {};
      for (const field of fields) values[field.name] = await hiddenAnswer(`${provider} ${field.label}: `);
      keys.push({ provider, key: composeKey(fields, values) });
    }
  }
  let failed = 0;
  for (const { provider, key } of keys) {
    const spec: SandboxRecord = { provider, cpu: null, memory_gib: null, timeout_minutes: defaultIdleMinutes(), image: null, connection: null };
    console.log(`${provider}: ${imageName(spec, recipe.image)}`);
    const driver = driverFor(provider, cfg, key, recipe.image);
    const findings = await (async () => {
      if (driver.buildImage && !(await driver.hasImage(recipe.image))) await driver.buildImage(recipe.image, recipe.steps, console.log);
      return checkProvider(driver, spec, {
        port: settingsOf(app, cfg).port,
        preload: app.preload?.script ?? "",
        timeoutMs: cfg.timeouts.providerCallSeconds * 1000,
        pollMs: cfg.timeouts.sandboxPollMs,
      });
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
