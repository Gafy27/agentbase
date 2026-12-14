// The seed writes the template into the session's config dir once, and a later start keeps what the session already has.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { claudeCode } from "./claude-code/index.ts";
import { seedCommand } from "./seed.ts";

test("the seed writes the template into the config dir, and a later start keeps the session's own file", () => {
  const home = mkdtempSync(join(tmpdir(), "agentbase-seed-"));
  try {
    const script = seedCommand(claudeCode.templates, '"$HOME/.agentbase/sessions/s1/claude"')!;
    const env = { ...process.env, HOME: home };
    execFileSync("sh", ["-c", script], { env });
    const dir = join(home, ".agentbase/sessions/s1/claude");
    assert.equal(readFileSync(join(dir, "settings.json"), "utf8"), "{}\n");

    writeFileSync(join(dir, "settings.json"), '{"theme":"dark"}');
    execFileSync("sh", ["-c", script], { env });
    assert.equal(readFileSync(join(dir, "settings.json"), "utf8"), '{"theme":"dark"}');
    // The seed is in the config dir only: $HOME/.claude, which CLAUDE_CONFIG_DIR overrides, stays empty.
    assert.equal(existsSync(join(home, ".claude")), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("an agent with no templates seeds nothing", () => {
  assert.equal(seedCommand(undefined, "$HOME/x"), undefined);
});
