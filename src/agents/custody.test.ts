import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeCode } from "./claude-code/index.ts";
import {
  LOGOUT_MESSAGE,
  login,
  logout,
  machineOf,
  machines,
  modelCredential,
  pair,
  providerKey,
  putMachine,
  removeMachine,
  status,
  storePath,
  type Ask,
} from "./custody.ts";

/** Each test gets its own config directory, so the real ~/.config is never touched. */
function isolate(): () => void {
  const previous = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  const home = mkdtempSync(join(tmpdir(), "agentbase-custody-"));
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = join(home, ".config");
  return () => {
    rmSync(home, { recursive: true, force: true });
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}

/** A scripted prompt: answers the terms with `agree`, and returns `typed` for any secret. */
const asks = (agree: boolean, typed: string): Ask & { prompts: string[] } => {
  const prompts: string[] = [];
  return {
    prompts,
    confirm: async (text) => (prompts.push(text), agree),
    secret: async (question) => (prompts.push(question), typed),
  };
};

test("login reads the secret, shows its agent's terms, stores a subscription token by its prefix, and writes mode 0600", async () => {
  const done = isolate();
  try {
    const ask = asks(true, "  sk-ant-oat01-test  ");
    assert.deepEqual(await login(ask), { agent: "claude-code", kind: "subscription" });
    // The secret is asked first: its prefix names the agent, and that agent's terms are shown before anything is stored.
    assert.equal(ask.prompts[0], "token or API key: ");
    assert.equal(ask.prompts[1], claudeCode.login.terms);
    assert.equal(modelCredential("anthropic")?.secret, "sk-ant-oat01-test");
    assert.equal(statSync(storePath()).mode & 0o777, 0o600);
  } finally {
    done();
  }
});

test("login stores nothing when the terms are not confirmed", async () => {
  const done = isolate();
  try {
    await assert.rejects(login(asks(false, "sk-ant-oat01-test")), /nothing was stored/);
    assert.equal(modelCredential("anthropic"), undefined);
  } finally {
    done();
  }
});

test("login with an API key is stored as one, and replaces the previous model credential", async () => {
  const done = isolate();
  try {
    await login(asks(true, "sk-ant-oat01-old"));
    assert.deepEqual(await login(asks(true, "sk-ant-api03-new")), { agent: "claude-code", kind: "api-key" });
    assert.deepEqual(modelCredential("anthropic"), { kind: "api-key", secret: "sk-ant-api03-new" });
    assert.equal(status().length, 1);
  } finally {
    done();
  }
});

test("pair stores a provider key, and status shows names and times but never a secret", async () => {
  const done = isolate();
  try {
    await pair("e2b", asks(false, "e2b-key-value"));
    await login(asks(true, "sk-ant-api03-value"));
    assert.equal(providerKey("e2b"), "e2b-key-value");
    const rows = status();
    assert.deepEqual(
      rows.map((r) => [r.type, r.kind ?? r.name]),
      [
        ["provider", "e2b"],
        ["model", "api-key"],
      ],
    );
    assert.ok(rows.every((r) => !JSON.stringify(r).includes("value")));
  } finally {
    done();
  }
});

test("logout removes only the model credential and returns the message", async () => {
  const done = isolate();
  try {
    await pair("daytona", asks(false, "daytona-key"));
    await login(asks(true, "sk-ant-api03-value"));
    assert.equal(logout(), LOGOUT_MESSAGE);
    assert.equal(modelCredential("anthropic"), undefined);
    assert.equal(providerKey("daytona"), "daytona-key");
  } finally {
    done();
  }
});

test("a machine record keeps its name, provider and sandbox id, and is replaced by name", () => {
  const done = isolate();
  try {
    putMachine("dev", "instabox", "sbx-1");
    putMachine("dev", "instabox", "sbx-2");
    putMachine("ops", "instabox", "sbx-3");
    assert.equal(machineOf("dev")?.sandbox_id, "sbx-2");
    assert.deepEqual(machines().map((m) => m.name), ["dev", "ops"]);
    removeMachine("dev");
    assert.equal(machineOf("dev"), undefined);
    assert.equal(machineOf("ops")?.sandbox_id, "sbx-3");
  } finally {
    done();
  }
});

test("a store file that does not match the schema is refused, not guessed at", () => {
  const done = isolate();
  try {
    mkdirSync(join(process.env.HOME!, ".config", "agentbase"), { recursive: true });
    writeFileSync(storePath(), JSON.stringify([{ type: "provider", name: "unknown", secret: "x", added_at: "2026-12-12T00:00:00Z" }]));
    assert.throws(() => status());
  } finally {
    done();
  }
});
