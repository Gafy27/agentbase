-- One SQLite file for one user. migrate() runs this whole file in one transaction on every start.
-- Ids are TEXT (UUID), timestamps are ISO-8601 TEXT, booleans are INTEGER, sealed values are BLOB, JSON is TEXT read through zod.
-- Every table except users carries user_id, and every query filters on it.

CREATE TABLE IF NOT EXISTS users (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- A named sandbox record. Its state is null until its instance exists. harness_session_id is the conversation --continue resumes.
-- A device machine (provider 'device') keeps only the SHA-256 of its daemon's token in device_token_hash (docs/devices.md).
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
  paired_ades         TEXT,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS machines_named ON machines (user_id, name) WHERE state IS NOT 'destroyed';

-- A provider key, sealed with the vault (src/credentials/vault.ts).
CREATE TABLE IF NOT EXISTS sandbox_connections (
  user_id    TEXT NOT NULL REFERENCES users,
  provider   TEXT NOT NULL,
  name       TEXT NOT NULL,
  sealed     BLOB NOT NULL,
  key_id     TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (user_id, provider, name)
);

-- A subscription token, sealed. One per user and provider.
CREATE TABLE IF NOT EXISTS subscriptions (
  user_id    TEXT NOT NULL REFERENCES users,
  provider   TEXT NOT NULL,
  sealed     BLOB NOT NULL,
  key_id     TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (user_id, provider)
);

-- One connection per connector and account. Sealed credential, plus the connector's own details as JSON. A sign-in whose token ends
-- (GitHub App, src/connectors/github/sign-in.ts) also has expires_at, when the sealed token ends, and renewal, its sealed refresh token.
CREATE TABLE IF NOT EXISTS connections (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users,
  connector  TEXT NOT NULL,
  account    TEXT NOT NULL DEFAULT '',
  sealed     BLOB,
  sealed_key_id TEXT,
  details    TEXT,
  access     TEXT NOT NULL DEFAULT 'read' CHECK (access IN ('read', 'write')),
  broken     TEXT,
  expires_at TEXT,
  renewal    BLOB,
  renewal_key_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (user_id, connector, account)
);

-- One agent session on a machine (P21). It keeps its agent, its conversation id, its repo and its model, so it can be resumed later. Its
-- directories follow from its id (src/agents/paths.ts), so nothing else is stored. ended_at is set when the session is ended. policy is
-- its permission mode. Deleted with its machine.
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
  key_id     TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- One turn of a session: one headless `claude -p` run. Its log is read by offset. read_offset is the end of the last complete line whose
-- events are stored, so a resumed pump neither repeats nor skips a line. approval_offset is the same for the turn's approval mailbox.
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
  -- The login the turn was given, sealed as the subscription stores it. The cloud compares it with the stored login when the run ends,
  -- so a refreshed login is kept only while the stored one is still the one this turn started with (cloud/src/logins.ts).
  login_sealed    BLOB,
  login_key_id    TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ended_at    TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS turns_one_running ON turns (session) WHERE state = 'running';

-- One event of a session. Stored before it is streamed. The id ascends, so a stream resumes from the last id it sent.
CREATE TABLE IF NOT EXISTS events (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users,
  session TEXT NOT NULL REFERENCES agent_sessions ON DELETE CASCADE,
  turn    TEXT REFERENCES turns ON DELETE CASCADE,
  kind    TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_by_session ON events (session, id);

-- The Composio user a person's tools run as (src/composio/box.ts). The id is opaque and is never a key of another table: every other table keys
-- on user_id, so this id is not a foreign key anywhere.
CREATE TABLE IF NOT EXISTS composio_identities (
  user_id          TEXT PRIMARY KEY REFERENCES users,
  composio_user_id TEXT NOT NULL UNIQUE,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- The tools a person has enabled, by Composio toolkit slug (for example gmail). Chosen in the CLI or the desktop app.
CREATE TABLE IF NOT EXISTS enabled_tools (
  user_id    TEXT NOT NULL REFERENCES users,
  tool       TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (user_id, tool)
);

-- The tool sync of one machine's ADE agents (src/composio/sweep.ts): what the last sync did and when the next may run. It lives here, not in
-- memory, so a restart resumes the sweep where it was.
CREATE TABLE IF NOT EXISTS machine_tool_syncs (
  user_id    TEXT NOT NULL REFERENCES users,
  machine_id TEXT NOT NULL REFERENCES machines,
  due        INTEGER NOT NULL DEFAULT 0,
  synced     TEXT,
  placed     INTEGER NOT NULL DEFAULT 0,
  synced_at  TEXT,
  failures   INTEGER NOT NULL DEFAULT 0,
  next_at    TEXT,
  error      TEXT,
  note       TEXT,
  PRIMARY KEY (user_id, machine_id)
);

-- A bearer token for the API. Only its SHA-256 is stored (src/api/tokens.ts): the value is shown once, when it is made. revoked_at
-- stops it at once and keeps the row, so a revoked token cannot be re-added by the start-up check (src/api/server.ts).
CREATE TABLE IF NOT EXISTS api_tokens (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users,
  name         TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_used_at TEXT,
  revoked_at   TEXT,
  UNIQUE (user_id, name)
);

-- The labels a provider cannot keep for us: SandboxPlease keeps no tag on a sandbox and no name on a snapshot, so the
-- machine tag of each sandbox and the image name of each snapshot live here (src/sandbox/sandboxplease/labels.ts).
CREATE TABLE IF NOT EXISTS sandbox_labels (
  provider  TEXT NOT NULL,
  kind      TEXT NOT NULL,
  object_id TEXT NOT NULL,
  label     TEXT NOT NULL,
  PRIMARY KEY (provider, kind, object_id)
);
