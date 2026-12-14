-- One SQLite file for one user (phase-20 D1, D2). migrate() runs this whole file in one transaction on every start.
-- Ids are TEXT (UUID), timestamps are ISO-8601 TEXT, booleans are INTEGER, sealed values are BLOB, JSON is TEXT read through zod.
-- Every table except users carries user_id, and every query filters on it.

CREATE TABLE IF NOT EXISTS users (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- A named sandbox record. Its state is null until its instance exists. harness_session_id is the conversation --continue resumes (D8).
-- A device machine (provider 'device') keeps only the SHA-256 of its daemon's token in device_token_hash (docs/device-sandboxes.md).
CREATE TABLE IF NOT EXISTS machines (
  id                  TEXT PRIMARY KEY,
  user_id             TEXT NOT NULL REFERENCES users,
  name                TEXT NOT NULL,
  provider            TEXT NOT NULL,
  provider_sandbox_id TEXT,
  connection          TEXT,
  base_image_tag      TEXT,
  image               TEXT,
  cpu                 INTEGER,
  memory_gib          INTEGER,
  timeout_minutes     INTEGER NOT NULL,
  state               TEXT,
  idle_at             TEXT,
  claimed_until       TEXT,
  harness_session_id  TEXT,
  device_token_hash   TEXT,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS machines_named ON machines (user_id, name) WHERE state IS NOT 'destroyed';

-- A provider key, sealed with the vault (src/credentials/vault.ts).
CREATE TABLE IF NOT EXISTS sandbox_connections (
  user_id    TEXT NOT NULL REFERENCES users,
  provider   TEXT NOT NULL,
  name       TEXT NOT NULL,
  sealed     BLOB NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (user_id, provider, name)
);

-- A subscription token, sealed. One per user and provider.
CREATE TABLE IF NOT EXISTS subscriptions (
  user_id    TEXT NOT NULL REFERENCES users,
  provider   TEXT NOT NULL,
  sealed     BLOB NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (user_id, provider)
);

-- One connection per connector and account. Sealed credential, plus the connector's own details as JSON.
CREATE TABLE IF NOT EXISTS connections (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users,
  connector  TEXT NOT NULL,
  account    TEXT NOT NULL DEFAULT '',
  sealed     BLOB,
  details    TEXT,
  access     TEXT NOT NULL DEFAULT 'read' CHECK (access IN ('read', 'write')),
  broken     TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (user_id, connector, account)
);

-- One agent session on a machine (P21). It keeps its agent, its conversation id, its repo and its model, so it can be resumed later. Its
-- directories follow from its id (src/agents/paths.ts), so nothing else is stored. ended_at is set when the session is ended (P21.3). policy is
-- its permission mode (P21.4). Deleted with its machine.
CREATE TABLE IF NOT EXISTS agent_sessions (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users,
  machine_id TEXT NOT NULL REFERENCES machines ON DELETE CASCADE,
  agent      TEXT NOT NULL,
  repo       TEXT,
  model      TEXT,
  policy     TEXT NOT NULL DEFAULT 'ask',
  ended_at   TEXT,
  base_sha   TEXT,
  bundle     BLOB,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- One turn of a session (P21.3): one headless `claude -p` run. Its log is read by offset. read_offset is the end of the last complete line whose
-- events are stored, so a resumed pump neither repeats nor skips a line. approval_offset is the same for the turn's approval mailbox (P21.4).
-- The partial index allows one running turn per session.
CREATE TABLE IF NOT EXISTS turns (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users,
  session         TEXT NOT NULL REFERENCES agent_sessions ON DELETE CASCADE,
  prompt          TEXT NOT NULL,
  state           TEXT NOT NULL,
  sandbox         TEXT,
  pid             TEXT,
  log_path        TEXT,
  read_offset     INTEGER NOT NULL DEFAULT 0,
  approval_offset INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ended_at    TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS turns_one_running ON turns (session) WHERE state = 'running';

-- One event of a session (P21.3 D4). Stored before it is streamed. The id ascends, so a stream resumes from the last id it sent.
CREATE TABLE IF NOT EXISTS events (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users,
  session TEXT NOT NULL REFERENCES agent_sessions ON DELETE CASCADE,
  turn    TEXT REFERENCES turns ON DELETE CASCADE,
  kind    TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_by_session ON events (session, id);

-- A placeholder the sandbox presents to the gateway (P19.2 D1). Only its SHA-256 is stored. It is bound to one machine and, for a
-- connector with a key, to one connection, and it is deleted with its machine (destroyMachine) or its session (endSession). scope is the JSON the connector minted it with.
-- session is the agent session the placeholder was minted for (null for a placeholder minted before sessions were recorded).
CREATE TABLE IF NOT EXISTS placeholders (
  hash          TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users,
  machine_id    TEXT NOT NULL REFERENCES machines ON DELETE CASCADE,
  connector     TEXT NOT NULL,
  connection_id TEXT REFERENCES connections ON DELETE CASCADE,
  scope         TEXT,
  session       TEXT,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
