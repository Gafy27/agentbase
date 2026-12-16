import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { Driver } from "./adapter.ts";
import { CHECK_TAG, checkProvider } from "./release-check.ts";

/** The paired app's preload, which the published check runs with (src/ades/t3/forwarded-host.cjs). */
const PRELOAD = readFileSync(new URL("../ades/t3/forwarded-host.cjs", import.meta.url), "utf8");

const spec = { provider: "e2b", cpu: null, memory_gib: null, timeout_minutes: 10, image: null, connection: null, id: null } as const;

// exec answers with the value of the first key its command contains (the root probe first, since its sudo fallback also names "command -v"); an Error answer fails that probe. `answers` overrides the healthy ones.
function fakeDriver(answers: Record<string, string | Error> = {}) {
  const created: string[] = [];
  const destroyed: string[] = [];
  const table: Record<string, string | Error> = { "id -u": "root\n", "command -v": "", "--version": "2.1.334", "setsid true": "ok\n", "$HOME/.claude": "", ...answers };
  const driver: Driver = {
    isGone: () => false,
    create: async (_spec, tag) => {
      created.push(tag);
      return "box-1";
    },
    suspend: async () => {},
    resume: async () => {},
    destroy: async (id) => {
      destroyed.push(id);
    },
    list: async () => [],
    exec: async (_id, command) => {
      const key = Object.keys(table).find((k) => command.includes(k));
      if (key === undefined) throw new Error(`no answer for ${command}`);
      const answer = table[key]!;
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
  return { driver, created, destroyed };
}

test("a healthy sandbox passes every probe; it is created under the check's tag and destroyed", async () => {
  const { driver, created, destroyed } = fakeDriver();
  const findings = await checkProvider(driver, spec);
  assert.deepEqual(findings.map((f) => f.ok), [true, true, true, true, true]);
  assert.deepEqual(created, [CHECK_TAG]);
  assert.deepEqual(destroyed, ["box-1"]);
});

test("a missing tool and a saved sign-in each fail their probe and are named", async () => {
  const missing = await checkProvider(fakeDriver({ "command -v": "missing rg\n" }).driver, spec);
  assert.equal(missing[0]!.ok, false);
  assert.equal(missing[0]!.detail, "missing rg");

  const saved = await checkProvider(fakeDriver({ "$HOME/.claude": "saved: $HOME/.claude/.credentials.json\n" }).driver, spec);
  assert.equal(saved[4]!.ok, false);
  assert.match(saved[4]!.detail, /\.credentials\.json/);
});

test("a probe whose command fails is recorded, the others still run, and the sandbox is still destroyed", async () => {
  const { driver, destroyed } = fakeDriver({ "--version": new Error("exit 127"), "setsid true": new Error("boom") });
  const findings = await checkProvider(driver, spec);
  assert.deepEqual(findings.map((f) => f.ok), [true, false, false, true, true]);
  assert.match(findings[1]!.detail, /exit 127/);
  assert.deepEqual(destroyed, ["box-1"]);
});

test("a create that fails throws, and nothing is destroyed", async () => {
  const { driver, destroyed } = fakeDriver();
  const failing = { ...driver, create: async () => { throw new Error("quota exceeded"); } };
  await assert.rejects(checkProvider(failing, spec), /quota exceeded/);
  assert.deepEqual(destroyed, []);
});

test("root steps go through the provider's own root exec when it has one, and fail when the sandbox user cannot reach root", async () => {
  // A sandbox user with no sudo: the sudo fallback reports it, so the probe fails and says why.
  const noSudo = fakeDriver({ "id -u": new Error("agentbase: this step needs root, and the sandbox user user is not root and has no passwordless sudo") });
  const refused = await checkProvider(noSudo.driver, spec);
  assert.equal(refused[3]!.check, "root steps");
  assert.equal(refused[3]!.ok, false);
  assert.match(refused[3]!.detail, /no passwordless sudo/);
  // The same sandbox, with a provider that runs a command as root itself (Agent37, Freestyle): the probe passes, without sudo.
  const asRoot: string[] = [];
  const withRoot: Driver = { ...noSudo.driver, execAsRoot: async (_id, command) => (asRoot.push(command), "root\n") };
  const passed = await checkProvider(withRoot, spec);
  assert.equal(passed[3]!.ok, true);
  assert.deepEqual(asRoot, ['test "$(id -u)" = 0 && echo root']);
});

// The published-port check, run for real on this machine: the fake driver runs its shell commands here, so the stand-in service and
// T3's preload really start, and "the edge" is a proxy that keeps none of the public host, as some providers' hops do.
async function freePort(): Promise<number> {
  const { createServer } = await import("node:net");
  return new Promise((done) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => done(port));
    });
  });
}

async function localDriver(edge: (servicePort: number) => Promise<string>): Promise<{ driver: Driver; port: number; stop: () => void }> {
  const { execSync } = await import("node:child_process");
  const port = await freePort();
  const healthy = fakeDriver().driver;
  const driver: Driver = {
    ...healthy,
    exec: async (id, command) => (command.includes("echo-server.cjs") || command.includes("public-url") || command.startsWith("tail") ? execSync(command, { shell: "/bin/sh", encoding: "utf8" }) : healthy.exec(id, command)),
    publishPort: async (_id, p) => ({ url: await edge(p), port: p }),
  };
  const { spawnSync } = await import("node:child_process");
  return { driver, port, stop: () => void spawnSync("pkill", ["-f", `echo-server.cjs ${port}`]) };
}

test("a published port whose edge keeps none of the public host still reaches the service as the published address, and the finding names what the edge sent", async (t) => {
  const { createServer, request } = await import("node:http");
  const servers: { close(): void; closeAllConnections(): void }[] = [];
  const edge = async (servicePort: number) => {
    const port = await freePort();
    const proxy = createServer((req, res) => {
      const headers = { ...req.headers, host: `localhost:${servicePort}`, "x-forwarded-proto": "http" };
      const out = request({ host: "127.0.0.1", port: servicePort, path: req.url, method: req.method, headers }, (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.pipe(res);
      });
      out.on("error", () => res.writeHead(502).end());
      req.pipe(out);
    }).listen(port, "127.0.0.1");
    servers.push(proxy);
    return `http://127.0.0.1:${port}`;
  };
  const { driver, port, stop } = await localDriver(edge);
  t.after(() => {
    stop();
    servers.forEach((s) => {
      s.closeAllConnections();
      s.close();
    });
  });
  const findings = await checkProvider(driver, spec, { port, preload: PRELOAD, timeoutMs: 10_000, pollMs: 100 });
  const published = findings.at(-1)!;
  assert.equal(published.check, "published port");
  assert.equal(published.ok, true, published.detail);
  assert.match(published.detail, /reaches the service as itself \(the edge sent host="localhost:\d+" x-forwarded-proto="http"\)$/);
});

test("a provider without published ports passes the check and says so", async () => {
  const findings = await checkProvider(fakeDriver().driver, spec, { port: 3774, preload: "", timeoutMs: 1000, pollMs: 100 });
  assert.deepEqual(findings.at(-1), { check: "published port", ok: true, detail: "this provider publishes no ports" });
});
