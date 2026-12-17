import assert from "node:assert/strict";
import { test } from "node:test";
import { Config } from "../../config.ts";
import { AGENTBASE_PROBE_DIR, installScript, serviceSettings, settingsOf, Version } from "../core.ts";
import { offerEndpoint, orca } from "./index.ts";

const cfg = Config.parse({});
const svc = serviceSettings(orca, cfg, {});
/** A v2 offer as `orca-ide pair` encodes it in its link: base64url JSON. Only the endpoint is read. */
const code = (endpoint: string) => Buffer.from(JSON.stringify({ v: 2, endpoint, deviceToken: "t", publicKeyB64: "k", scope: "runtime" })).toString("base64url");
const pairOutput = (pairingUrl: string, available = true) =>
  JSON.stringify({ id: "x", ok: true, result: { available, scope: "runtime", endpoint: "wss://6768-a.example.test", pairingUrl }, _meta: {} }, null, 2);

test("Orca installs the checksummed server tarball for the sandbox's architecture, under its own prefix and port", () => {
  assert.deepEqual([svc.prefix, svc.bin, svc.port, svc.unit, svc.probeDir], ["/opt/orca", "/usr/local/bin/orca-ide", 6768, "agentbase-orca", AGENTBASE_PROBE_DIR]);
  const s = installScript(orca, svc, Version.parse("1.4.313"));
  assert.ok(s.includes("x86_64|amd64) file='orca-server-linux-x64.tar.gz'"));
  assert.ok(s.includes("aarch64|arm64) file='orca-server-linux-arm64.tar.gz'"));
  assert.ok(s.includes("https://github.com/stablyai/orca/releases/download/v1.4.313/orca-server-sha256sums.txt"));
  assert.ok(s.includes('[ ! -x "/opt/orca/$v/bin/orca-ide" ]'), "the binary is the tarball's launcher");
  assert.equal(settingsOf(orca, Config.parse({ ades: { orca: { port: 7000 } } })).port, 7000, "a person's block overrides the defaults");
});

test("Orca serves on its port with its own profile per machine, without its own supervisor or a pairing in the log", () => {
  const launch = orca.launch(svc);
  assert.equal(launch, 'env ORCA_USER_DATA_PATH="$base" ORCA_INSTANCE_ID="$identity" /usr/local/bin/orca-ide serve --port 6768 --bind 0.0.0.0 --allow-public --no-pairing');
  assert.ok(!launch.includes("--supervise"), "agentbase owns the restarts and the version");
});

test("a pairing asks the running server for a fresh link that dials the published address", () => {
  const pairing = orca.pairing(svc);
  assert.ok(pairing.startsWith('url=$(cat "$dir/public-url")\n'));
  assert.ok(pairing.endsWith('pair --address "$url" --rotate --json'));
  assert.ok(pairing.includes('ORCA_USER_DATA_PATH="$base"'), "the pairing asks the server of this machine's profile");
});

test("the link is the offer orca-ide pair printed, and only when it dials the published host", () => {
  const c = code("wss://6768-a.example.test");
  assert.equal(orca.parseCode(pairOutput(`orca://pair?code=${c}`)), c);
  assert.equal(orca.parseCode(pairOutput(`orca://pair?code=${c}`, false)), null, "an offer that is not available gives no link");
  assert.equal(orca.parseCode(pairOutput(`orca://pairing?code=${c}`)), null, "only the exact pair host");
  assert.equal(orca.parseCode(pairOutput("orca://pair?code=bad code")), null);
  assert.equal(orca.parseCode("Pairing is unavailable (disabled_by_operator)."), null);
  assert.equal(orca.link("https://6768-a.example.test/", c), `orca://pair?code=${c}`);
  assert.throws(() => orca.link("https://6768-b.example.test", c), /dials 6768-a\.example\.test, not the published address 6768-b\.example\.test/);
  assert.throws(() => orca.link("https://6768-a.example.test", "notjson"), /not one agentbase can read/);
  assert.equal(offerEndpoint(code("https://x.example.test")), null, "an endpoint must be a WebSocket URL");
});

test("the desktop app is told to paste the link into Orca's own settings, since Orca does not open it", () => {
  assert.equal(orca.scheme, "orca");
  assert.equal(orca.pasteInto, "Settings → Remote Orca Servers → Add Server");
  assert.equal(orca.removeFrom, "Settings → Remote Orca Servers");
});
