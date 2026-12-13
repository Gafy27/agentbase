import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LOGOUT_MESSAGE,
  TERMS,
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
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "agentbase-custody-"));
  return () => {
    rmSync(process.env.XDG_CONFIG_HOME!, { recursive: true, force: true });
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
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

test("login shows the terms, stores a subscription token by its prefix, and writes mode 0600", async () => {
  const done = isolate();
  try {
    const ask = asks(true, "  sk-ant-oat01-test  ");
    assert.equal(await login(ask), "claude-subscription");
    assert.equal(ask.prompts[0], TERMS);
    assert.equal(modelCredential()?.secret, "sk-ant-oat01-test");
    assert.equal(statSync(storePath()).mode & 0o777, 0o600);
  } finally {
    done();
  }
});

test("login stores nothing when the terms are not confirmed", async () => {
  const done = isolate();
  try {
    await assert.rejects(login(asks(false, "sk-ant-oat01-test")), /nothing was stored/);
    assert.equal(modelCredential(), undefined);
  } finally {
    done();
  }
});

test("login with an API key is stored as one, and replaces the previous model credential", async () => {
  const done = isolate();
  try {
    await login(asks(true, "sk-ant-oat01-old"));
    assert.equal(await login(asks(true, "sk-ant-api03-new")), "anthropic-api-key");
    assert.deepEqual(modelCredential(), { kind: "anthropic-api-key", secret: "sk-ant-api03-new" });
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
        ["model", "anthropic-api-key"],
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
    assert.equal(modelCredential(), undefined);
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
    mkdirSync(join(process.env.XDG_CONFIG_HOME!, "agentbase"), { recursive: true });
    writeFileSync(storePath(), JSON.stringify([{ type: "provider", name: "unknown", secret: "x", added_at: "2026-12-12T00:00:00Z" }]));
    assert.throws(() => status());
  } finally {
    done();
  }
});
