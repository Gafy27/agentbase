// The release check (P6.1 D8). After a tag is published, it starts one sandbox per provider from the image the service would
// use, runs the probes below, and destroys the sandbox. It sends no model request and uses no model key. Run it by hand:
//   npm run release-check
// It reads each provider's own key variable (E2B_API_KEY, DAYTONA_API_KEY, INSTABOX_API_KEY, FREESTYLE_API_KEY) and AGENTBASE_IMAGE_TAG. The
// worker itself reads no key from the environment (P8.1 D5); this operator check is the one place that does.

import { fileURLToPath } from "node:url";
import { z } from "zod";
import { DEFAULT_TIMEOUT_MINUTES, PROVIDERS, type SandboxSpec } from "../agent-spec/index.ts";
import { Config, imageName, type Driver } from "./adapter.ts";
import { driverFor } from "./index.ts";

/** Not a machine id, so the worker's sweep never destroys the check's sandbox (adapter.ts list). */
export const CHECK_TAG = "release-check";

/** What the image must leave on the path: the recipe's installs (image/Dockerfile) and the adapter's shell lines. */
const ImageTool = z.enum(["node", "npm", "git", "gh", "rg", "jq", "claude", "codex", "setsid", "ps", "tail", "base64"]);
/** Files a saved sign-in leaves in the image: the harness CLIs' credentials and gh's hosts file (Linux paths; B-39). */
const SignInFile = z.enum(["$HOME/.claude/.credentials.json", "$HOME/.codex/auth.json", "$HOME/.config/gh/hosts.yml"]);

interface Probe {
  check: string;
  /** One provider call: a shell command run in the sandbox. */
  command: string;
  /** The stdout that passes. Without it, the probe passes when its command exits 0. */
  expect?: string;
}

const PROBES: Probe[] = [
  {
    check: "tools on the path",
    command: `for t in ${ImageTool.options.join(" ")}; do command -v "$t" >/dev/null || echo "missing $t"; done`,
    expect: "",
  },
  { check: "harness versions", command: "claude --version && codex --version" },
  {
    check: "adapter shell",
    command: "setsid true && ps -o stat= -p $$ >/dev/null && printf ok | base64 -w0 | base64 -d",
    expect: "ok",
  },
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
export async function checkProvider(driver: Driver, spec: SandboxSpec): Promise<Finding[]> {
  const id = await driver.create(spec, CHECK_TAG);
  try {
    const findings: Finding[] = [];
    for (const { check, command, expect } of PROBES) {
      try {
        const out = (await driver.exec(id, command)).trim();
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

async function main(): Promise<number> {
  const cfg = Config.parse(process.env);
  const keys = PROVIDERS.flatMap((p) => {
    const key = process.env[`${p.toUpperCase()}_API_KEY`];
    return key ? [{ provider: p, key }] : [];
  });
  if (keys.length === 0) {
    console.error("no provider key is set; nothing to check");
    return 1;
  }
  let failed = 0;
  for (const { provider, key } of keys) {
    const spec: SandboxSpec = { provider, cpu: null, memory_gib: null, timeout_minutes: DEFAULT_TIMEOUT_MINUTES, image: null, connection: null, id: null };
    console.log(`${provider}: ${imageName(spec, cfg.AGENTBASE_IMAGE_TAG)}`);
    const findings = await checkProvider(driverFor(provider, cfg, key), spec).catch((err): Finding[] => [{ check: "sandbox", ok: false, detail: errorText(err) }]);
    for (const f of findings) {
      console.log(`  ${f.ok ? "ok  " : "FAIL"} ${f.check}: ${f.detail}`);
      if (!f.ok) failed++;
    }
  }
  console.log(failed === 0 ? "release check passed" : `release check failed: ${failed} check(s)`);
  return failed === 0 ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await main();
