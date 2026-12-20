// P4.1: turns, events and git credentials. P5.2: approvals. The sandbox is replaced by an in-memory fake that keeps each turn's log and its
// approval mailbox as files, so these tests show what the Worker and the pump ask of E2B and what they store. Each pump tick runs with
// runDurableObjectAlarm, never on a timer.
import { SELF, env, fetchMock, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userObject } from "../src/access";
import { loadSettings, vaultKeyring } from "../src/settings";
import { sealColumn } from "../src/vault";
import { gitScript, type GitBinding } from "../src/git";
import { planTick } from "../src/turns";
import { createNormalizer } from "../../src/agents/claude-code/stream.ts";

// The fake sandbox. Each turn's log is a file the fake keeps; `tail` reads it from an offset, as the pump does.
const fake = vi.hoisted(() => {
  const files = new Map<string, string>();
  const commands: string[] = [];
  const state = { failNext: 0, gone: false, seq: 0, sandboxes: new Set<string>() };
  const driver = {
    timeout: { min: 1, max: 1440 },
    sizes: { fixed: true },
    async create() {
      const id = `sbx_${++state.seq}`;
      state.sandboxes.add(id);
      return id;
    },
    async pause() {},
    async resume() {},
    async destroy() {},
    async list() {
      return [...state.sandboxes].map((id) => ({ id, state: "running" as const, metadata: {} }));
    },
    async run(_key: string, _id: string, command: string) {
      commands.push(command);
      const tail = /^tail -c \+(\d+) "([^"]+)"/.exec(command);
      if (!tail) return "";
      if (state.gone) throw Object.assign(new Error("sandbox not found"), { name: "NotFoundError" });
      if (state.failNext > 0) {
        state.failNext -= 1;
        throw new Error("provider timed out");
      }
      return Buffer.from(files.get(tail[2]) ?? "", "utf8")
        .subarray(Number(tail[1]) - 1)
        .toString("utf8");
    },
    async start(_key: string, _id: string, command: string) {
      commands.push(command);
      return 4242;
    },
    isGone: (err: unknown) => err instanceof Error && err.name === "NotFoundError",
  };
  return { files, commands, state, driver };
});

vi.mock("../src/e2b", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/e2b")>()),
  e2b: fake.driver,
}));

const ORIGIN = "http://localhost:8787";
const WORKOS = "https://api.workos.com";
const VERIFIER = "v".repeat(43);
const E2B_KEY = "e2b_NOTAREALKEY_0123456789abcdef0123456789";
const GITHUB_TOKEN = "ghp_NOTAREALTOKEN0123456789abcdefghijklmnop";
const CLAUDE_LOGIN = JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat-test", refreshToken: "sk-ant-ort-test", expiresAt: 4102444800000 } });

// A claude stream-json run: the init line, one answer, the result. Then the exit line the turn's command writes.
const line = (value: unknown) => `${JSON.stringify(value)}\n`;
const INIT = line({ type: "system", subtype: "init" });
const ANSWER = line({ type: "assistant", message: { content: [{ type: "text", text: "4" }] } });
const RESULT = line({ type: "result", subtype: "success", is_error: false, result: "4", stop_reason: "end_turn" });
const exitLine = (status: number) => `\nagentbase-exit:${status}\n`;

beforeEach(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
  fake.files.clear();
  fake.commands.length = 0;
  fake.state.failNext = 0;
  fake.state.gone = false;
  fake.state.sandboxes.clear();
});
afterEach(() => {
  fetchMock.deactivate();
  vi.restoreAllMocks();
});

describe("the pump's tick (pure)", () => {
  it("consumes complete lines only, and leaves a partial last line for the next tick", () => {
    const first = planTick(`${INIT}${ANSWER.slice(0, 20)}`, createNormalizer());
    expect(first.events.map((e) => e.kind)).toEqual(["status"]);
    expect(first.consumed).toBe(Buffer.byteLength(INIT));
    expect(first.exit).toBeNull();
  });

  it("reads the exit line and stops there, passing over blank lines", () => {
    const tick = planTick(`${INIT}${RESULT}${exitLine(0)}trailing\n`, createNormalizer());
    expect(tick.exit).toBe(0);
    expect(tick.events.map((e) => e.kind)).toEqual(["status", "turn_end"]);
  });

  it("counts consumed bytes in UTF-8, not characters", () => {
    const text = line({ type: "assistant", message: { content: [{ type: "text", text: "héllo ✓" }] } });
    expect(planTick(text, createNormalizer()).consumed).toBe(Buffer.byteLength(text, "utf8"));
  });

  it("with no complete line, consumes nothing", () => {
    expect(planTick("no newline yet", createNormalizer())).toEqual({ consumed: 0, events: [], exit: null });
  });
});

describe("git credentials in the sandbox", () => {
  const binding: GitBinding = { id: "conn-1", host: "github.com", username: "x-access-token", token: GITHUB_TOKEN };

  it("with no connection, writes nothing", () => {
    expect(gitScript([])).toBeNull();
  });

  it("writes the helper and an owner-only cache file, and never the token in plain text", () => {
    const script = gitScript([binding]) ?? "";
    expect(script).toContain("git-credential-agentbase");
    expect(script).toContain("umask 077");
    expect(script).not.toContain(GITHUB_TOKEN);
    const sent = /printf %s (\S+) \| base64 -d > "?\$?[^ ]*conn-1\.json/.exec(script);
    expect(sent).not.toBeNull();
    const entry = JSON.parse(Buffer.from(sent![1], "base64").toString("utf8"));
    expect(entry).toEqual({ id: "conn-1", hosts: ["github.com"], username: "x-access-token", token: GITHUB_TOKEN });
  });

});

describe("settings for the turn limits", () => {
  it("each limit has a default, and an environment value overrides it", () => {
    const bare = { ...env, PUMP_SECONDS: undefined, PUMP_MAX_FAILURES: undefined, MAX_PROMPT_BYTES: undefined };
    const defaults = loadSettings(bare);
    expect(defaults.PUMP_MAX_FAILURES).toBe(5);
    expect(defaults.MAX_PROMPT_BYTES).toBe(64 * 1024);
    expect(loadSettings({ ...bare, PUMP_MAX_FAILURES: "2" }).PUMP_MAX_FAILURES).toBe(2);
    expect(loadSettings(env).PUMP_SECONDS).toBe(3600);
  });

  it("the approval timings have defaults that match the local server's (600 s deadline, 10 s grace), and the open-request tick is 1 s", () => {
    const bare = { ...env, APPROVAL_SECONDS: undefined, APPROVAL_GRACE_SECONDS: undefined, APPROVAL_PUMP_SECONDS: undefined };
    const defaults = loadSettings(bare);
    expect(defaults).toMatchObject({ APPROVAL_SECONDS: 600, APPROVAL_GRACE_SECONDS: 10, APPROVAL_PUMP_SECONDS: 1 });
    expect(loadSettings({ ...bare, APPROVAL_SECONDS: "30" }).APPROVAL_SECONDS).toBe(30);
  });
});
