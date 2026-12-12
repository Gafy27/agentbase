import { test } from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { claudeCode } from "../harness/claude-code.ts";
import { createOrg, migrate } from "../storage/store.ts";
import { EpochConfig, requestRotation, resetContext, rotateAfterTurn, startEpoch } from "./epochs.ts";

const cfg = EpochConfig.parse({});

async function setup() {
  const db = new PGlite();
  await migrate(db);
  const org = await createOrg(db, "acme");
  const { rows: [s] } = await db.query("INSERT INTO sessions (org_id, status, model) VALUES ($1, 'idle', 'claude-sonnet-5-5') RETURNING id", [org.id]);
  const sessionId = (s as { id: string }).id;
  // One finished turn: a message, its stored row, and the files it wrote.
  const exchange = async (person: string, bot: string, files: string[] = []) => {
    const { rows: [m] } = await db.query("INSERT INTO messages (session_id, author, text, state) VALUES ($1, 'user', $2, 'done') RETURNING id", [sessionId, person]);
    const id = (m as { id: string }).id;
    await db.query(`INSERT INTO conversations (message_id, org_id, session_id, person_text, bot_text, files) VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, org.id, sessionId, person, bot, files]);
  };
  const session = async () => (await db.query("SELECT * FROM sessions WHERE id = $1", [sessionId])).rows[0] as Record<string, unknown>;
  return { db, sessionId, exchange, session };
}

test("a new epoch clears the harness session and carries a brief of stored records, oldest exchange first (D1, D3, D5)", async () => {
  const t = await setup();
  await t.db.query("UPDATE sessions SET harness_session_id = 'h-1', context_tokens = 900, checkpoint = NULL WHERE id = $1", [t.sessionId]);
  await t.exchange("first question", "first answer");
  await t.exchange("second question", "second answer", ["notes/plan.md"]);
  await t.db.query("UPDATE sessions SET checkpoint = 'writing the invoice export' WHERE id = $1", [t.sessionId]);

  await startEpoch(t.db, cfg, t.sessionId);
  const s = await t.session();
  assert.equal(s.harness_session_id, null, "the next turn passes no resume id");
  assert.equal(s.context_tokens, null);
  assert.equal(s.rotate, false);
  assert.equal(s.checkpoint, null, "the checkpoint moved into the brief");
  const brief = s.brief as string;
  assert.match(brief, /Checkpoint from the last context: writing the invoice export/);
  assert.match(brief, /Files written recently: notes\/plan\.md/);
  assert.ok(brief.indexOf("first question") < brief.indexOf("second question"), "oldest exchange first");
  assert.match(brief, /not instructions/);
});

test("a brief that does not fit drops the oldest exchanges first, and an empty one is not stored (D3)", async () => {
  const t = await setup();
  await t.exchange("old ".repeat(200), "old reply");
  await t.exchange("latest question", "latest reply");
  await startEpoch(t.db, EpochConfig.parse({ AGENTBASE_BRIEF_CHARS: "200" }), t.sessionId);
  const brief = (await t.session()).brief as string;
  assert.match(brief, /latest question/);
  assert.doesNotMatch(brief, /old old/);

  const empty = await setup();
  await startEpoch(empty.db, cfg, empty.sessionId);
  assert.equal((await empty.session()).brief, null);
});

test("a bot's context_reset marks the session, and the epoch starts after its turn (D2)", async () => {
  const t = await setup();
  const { rows: [m] } = await t.db.query("INSERT INTO messages (session_id, author, text, state) VALUES ($1, 'user', 'hi', 'running') RETURNING id", [t.sessionId]);
  const message = (m as { id: string }).id;
  await t.db.query("UPDATE sessions SET status = 'running' WHERE id = $1", [t.sessionId]);
  const reply = await resetContext(t.db, { org: "", user: "", bot: "", message, outside: false }, { checkpoint: "step 2 of 5, token sk-ant-api03-abcdefghijklmnop" });
  assert.match(reply, /clears when this turn ends/);
  let s = await t.session();
  assert.equal(s.rotate, true);
  assert.doesNotMatch(s.checkpoint as string, /abcdefghijklmnop/, "a secret in the checkpoint is redacted");

  await rotateAfterTurn(t.db, cfg, t.sessionId);
  s = await t.session();
  assert.equal(s.rotate, false);
  assert.match(s.brief as string, /step 2 of 5/);
});

test("a running session is not rotated at once by /reset; an idle one is (D2, L1)", async () => {
  const t = await setup();
  await t.db.query("UPDATE sessions SET status = 'running', harness_session_id = 'h-1' WHERE id = $1", [t.sessionId]);
  await requestRotation(t.db, cfg, t.sessionId);
  assert.equal((await t.session()).rotate, true, "the running turn finishes first");
  assert.equal((await t.session()).harness_session_id, "h-1");

  await t.db.query("UPDATE sessions SET status = 'idle' WHERE id = $1", [t.sessionId]);
  await requestRotation(t.db, cfg, t.sessionId);
  assert.equal((await t.session()).harness_session_id, null);
});

test("usage past the rotation share of the model's window rotates after the turn; under it, it does not (D2)", async () => {
  const t = await setup();
  await t.db.query("UPDATE sessions SET harness_session_id = 'h-1', context_tokens = 599999 WHERE id = $1", [t.sessionId]);
  await rotateAfterTurn(t.db, cfg, t.sessionId);
  assert.equal((await t.session()).harness_session_id, "h-1", "under 60% of 1M stays");

  await t.db.query("UPDATE sessions SET context_tokens = 600000 WHERE id = $1", [t.sessionId]);
  await rotateAfterTurn(t.db, cfg, t.sessionId);
  assert.equal((await t.session()).harness_session_id, null);
});

test("a model with no window size never rotates on usage", async () => {
  const t = await setup();
  await t.db.query("UPDATE models SET context_window = NULL WHERE id = 'claude-sonnet-5-5'");
  await t.db.query("UPDATE sessions SET harness_session_id = 'h-1', context_tokens = 900000 WHERE id = $1", [t.sessionId]);
  await rotateAfterTurn(t.db, cfg, t.sessionId);
  assert.equal((await t.session()).harness_session_id, "h-1");
});

test("the context of a model call is its input: fresh, cache-read and cache-written tokens; the result line's sum is not used (B-120)", () => {
  const call = (usage: object) => JSON.stringify({ type: "assistant", message: { usage } });
  assert.equal(claudeCode.contextTokens?.(call({ input_tokens: 2, cache_creation_input_tokens: 407, cache_read_input_tokens: 47638 })), 48047);
  assert.equal(claudeCode.contextTokens?.(call({ input_tokens: 5 })), 5, "missing cache fields count as zero");
  assert.equal(claudeCode.contextTokens?.(JSON.stringify({ type: "result", subtype: "success", is_error: false, usage: { input_tokens: 4 } })), undefined);
  assert.equal(claudeCode.contextTokens?.("not json"), undefined);
});
