-- P1.2: all control-plane state in one Postgres database. Applied by migrate() in db.ts.
-- Statements are separated by a semicolon at the end of a line. Row shapes are checked by zod in entities.ts.
-- Org ownership: orgs own api_keys, agents and sessions directly; every other row reaches its org through them.

CREATE TABLE IF NOT EXISTS orgs (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS api_keys (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id     uuid NOT NULL REFERENCES orgs,
  prefix     text NOT NULL,
  key_hash   text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);
CREATE TABLE IF NOT EXISTS agents (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id     uuid NOT NULL REFERENCES orgs,
  name       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, name)
);
CREATE TABLE IF NOT EXISTS agent_versions (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id   uuid NOT NULL REFERENCES agents,
  number     integer NOT NULL,
  version_id text NOT NULL,
  canonical  jsonb NOT NULL,
  yaml       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (agent_id, version_id),
  UNIQUE (agent_id, number)
);
CREATE TABLE IF NOT EXISTS sessions (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id             uuid NOT NULL REFERENCES orgs,
  agent_version_id   uuid NOT NULL REFERENCES agent_versions,
  status             text NOT NULL,
  harness_session_id text,
  machine_id         uuid,
  last_seq           integer NOT NULL DEFAULT 0,
  idempotency_key    text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, idempotency_key)
);
CREATE TABLE IF NOT EXISTS messages (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES sessions,
  author     text NOT NULL,
  text       text NOT NULL,
  state      text NOT NULL DEFAULT 'pending',
  idempotency_key text,
  -- P2.1 D1: the claim. A running message whose lease has expired is claimable again.
  lease_owner      text,
  lease_expires_at timestamptz,
  -- P2.1 D3: where the detached harness process writes, recorded once it starts.
  process_id text,
  log_path   text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (session_id, idempotency_key)
);
-- P2.1 L2: a session has at most one message in flight, so at most one lease.
CREATE UNIQUE INDEX IF NOT EXISTS one_open_message ON messages (session_id) WHERE state IN ('pending', 'running');
-- How many times a worker has claimed the message. A turn that keeps failing is failed after AGENTBASE_TURN_ATTEMPTS, not retried for good.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS attempts int NOT NULL DEFAULT 0;
-- P18.2 D2: a chat turn, or an interactive terminal session. The lease and placeholder columns serve both kinds.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'turn' CHECK (kind IN ('turn', 'interactive'));
CREATE TABLE IF NOT EXISTS events (
  session_id uuid NOT NULL REFERENCES sessions,
  seq        integer NOT NULL,
  message_id uuid REFERENCES messages,
  kind       text NOT NULL,
  payload    jsonb NOT NULL,
  raw        text,
  -- P2.1 D2: byte offset in the message's log file where the line ends. Null for events the service writes itself.
  log_end    integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, seq)
);
CREATE UNIQUE INDEX IF NOT EXISTS events_log_end ON events (message_id, log_end) WHERE log_end IS NOT NULL;
CREATE TABLE IF NOT EXISTS machines (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id          uuid NOT NULL REFERENCES sessions,
  provider            text NOT NULL,
  provider_sandbox_id text,
  base_image_tag      text NOT NULL,
  state               text NOT NULL,
  idle_at             timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now()
);
-- P1.4 D2: one user per org in v1 (Q19), and that user is the owner, so there is no role column.
CREATE TABLE IF NOT EXISTS users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL UNIQUE REFERENCES orgs,
  email         text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
-- P1.4 D4: CLI tokens ('cli') and one-time handoff codes ('code'). Hashed like API keys, never stored in the clear.
CREATE TABLE IF NOT EXISTS tokens (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users,
  kind       text NOT NULL CHECK (kind IN ('cli', 'code')),
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- P1.4 D7: failed logins counted per account ('email:...') and per source address ('ip:...'). Locked while locked_until is in the future.
CREATE TABLE IF NOT EXISTS login_throttle (
  key          text PRIMARY KEY,
  failures     integer NOT NULL DEFAULT 0,
  locked_until timestamptz
);
-- P3.3 D1, amended by the owner: a subscription token is kept here, encrypted (src/credentials/vault.ts). One per user and
-- provider. P3.3 D2: it serves that user's sessions only. Expiry is the expected one-year date (B-18).
CREATE TABLE IF NOT EXISTS subscriptions (
  user_id    uuid NOT NULL REFERENCES users,
  provider   text NOT NULL,
  sealed     bytea NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, provider)
);
-- P3.3 D4: the person who created a session. Null for a session created with an organization API key.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES users;
-- P5.1 D1, D3: a machine row is either one session's machine (session_id set, no name) or a named sandbox record (name and
-- org set, no session). A record has no instance until a session starts one, so its state is null until then.
ALTER TABLE machines ADD COLUMN IF NOT EXISTS org_id uuid REFERENCES orgs;
UPDATE machines m SET org_id = s.org_id FROM sessions s WHERE s.id = m.session_id AND m.org_id IS NULL;
ALTER TABLE machines ALTER COLUMN org_id SET NOT NULL;
ALTER TABLE machines ALTER COLUMN session_id DROP NOT NULL;
ALTER TABLE machines ALTER COLUMN base_image_tag DROP NOT NULL;
ALTER TABLE machines ALTER COLUMN state DROP NOT NULL;
ALTER TABLE machines ADD COLUMN IF NOT EXISTS name text;
ALTER TABLE machines ADD COLUMN IF NOT EXISTS cpu integer;
ALTER TABLE machines ADD COLUMN IF NOT EXISTS memory_gib integer;
ALTER TABLE machines ADD COLUMN IF NOT EXISTS image text;
ALTER TABLE machines ADD COLUMN IF NOT EXISTS timeout_minutes integer;
-- P5.1 D1: a name is unique among the org's live records. A destroyed record keeps its row and frees its name.
CREATE UNIQUE INDEX IF NOT EXISTS machines_named ON machines (org_id, name) WHERE name IS NOT NULL AND state IS DISTINCT FROM 'destroyed';
-- P8.1 D1, D2: a sandbox provider key, sealed with the vault (src/credentials/vault.ts). One per org, provider and connection name.
CREATE TABLE IF NOT EXISTS sandbox_connections (
  org_id     uuid NOT NULL REFERENCES orgs,
  provider   text NOT NULL,
  name       text NOT NULL,
  sealed     bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, provider, name)
);
-- P8.1 D6: the connection a machine runs on. Set when the machine row is made with one, or when its instance is first created.
ALTER TABLE machines ADD COLUMN IF NOT EXISTS connection text;
-- P10.1 D3, D8: the placeholder a turn's sandbox holds instead of a model credential, stored as a hash. It works only while its
-- message and session are running, so a finished turn or a stopped session ends it with no revoke column; endTurn deletes the row.
CREATE TABLE IF NOT EXISTS model_tokens (
  token_hash text PRIMARY KEY,
  message_id uuid NOT NULL REFERENCES messages,
  user_id    uuid NOT NULL REFERENCES users,
  provider   text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- P10.1 D10: one row of numbers per proxied request. No body, header or credential is ever stored.
CREATE TABLE IF NOT EXISTS model_usage (
  message_id uuid NOT NULL REFERENCES messages,
  provider   text NOT NULL,
  route      text NOT NULL,
  status     integer NOT NULL,
  ttfb_ms    integer,
  total_ms   integer NOT NULL,
  bytes_in   integer NOT NULL,
  bytes_out  integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- P9.1 D1: a person's membership in an org, with a role. At most one active row per person and org; a removed row stays for history.
CREATE TABLE IF NOT EXISTS memberships (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id     uuid NOT NULL REFERENCES orgs,
  user_id    uuid NOT NULL REFERENCES users,
  role       text NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
  status     text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'removed')),
  invited_by uuid REFERENCES users,
  joined_at  timestamptz NOT NULL DEFAULT now(),
  left_at    timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS one_active_membership ON memberships (org_id, user_id) WHERE status = 'active';
-- P9.1 D1: the person's org moves to memberships. The column stays, empty for new accounts; it is dropped in a later release.
ALTER TABLE users ALTER COLUMN org_id DROP NOT NULL;
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_org_id_key;
-- Google sign-in (P1.5): an account made by Google has no password, so it has no hash to check.
ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL;
-- A person who was in an org before memberships existed becomes its owner. A removed membership is never brought back.
INSERT INTO memberships (org_id, user_id, role)
  SELECT u.org_id, u.id, 'owner' FROM users u
  WHERE u.org_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.org_id = u.org_id AND m.user_id = u.id);
-- P9.1 D1, Q53: the org a CLI token works in. Set by org switch; a login code carries it into the token it is exchanged for.
ALTER TABLE tokens ADD COLUMN IF NOT EXISTS org_id uuid REFERENCES orgs;
UPDATE tokens t SET org_id = u.org_id FROM users u WHERE u.id = t.user_id AND t.org_id IS NULL AND u.org_id IS NOT NULL;
-- P9.1 D4: a key's creator, expiry and last use. A key made before this gets the org's first member as creator, and 90 days.
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES users;
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS expires_at timestamptz;
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS last_used_at timestamptz;
UPDATE api_keys k SET user_id = (SELECT m.user_id FROM memberships m WHERE m.org_id = k.org_id AND m.status = 'active' ORDER BY m.joined_at LIMIT 1)
  WHERE k.user_id IS NULL;
UPDATE api_keys SET expires_at = now() + interval '90 days' WHERE expires_at IS NULL;
ALTER TABLE api_keys ALTER COLUMN expires_at SET NOT NULL;
-- P9.1 D3, L2: who sent a user message. Null for a message sent with a key that has no person.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES users;
UPDATE messages m SET user_id = s.user_id FROM sessions s WHERE s.id = m.session_id AND m.author = 'user' AND m.user_id IS NULL AND s.user_id IS NOT NULL;
-- P9.1 D3: a turn with no person pays with the org's key, so its placeholder has no user.
ALTER TABLE model_tokens ALTER COLUMN user_id DROP NOT NULL;
-- P9.1 D3: the org's own model key per provider, sealed with the vault like a provider connection. Set by an owner or admin.
CREATE TABLE IF NOT EXISTS model_keys (
  org_id     uuid NOT NULL REFERENCES orgs,
  provider   text NOT NULL,
  sealed     bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, provider)
);
-- P9.1 D6: a one-time invite code, stored only as its hash. created_by is null for an invite the operator made.
CREATE TABLE IF NOT EXISTS invites (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES orgs,
  role        text NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
  code_hash   text NOT NULL UNIQUE,
  note        text,
  created_by  uuid REFERENCES users,
  expires_at  timestamptz NOT NULL,
  redeemed_by uuid REFERENCES users,
  redeemed_at timestamptz,
  revoked_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
-- P9.1 D6: a person added by email has no code. Whoever signs up with that email joins, with no personal org.
ALTER TABLE invites ALTER COLUMN code_hash DROP NOT NULL;
ALTER TABLE invites ADD COLUMN IF NOT EXISTS email text;
CREATE UNIQUE INDEX IF NOT EXISTS one_pending_email_invite ON invites (org_id, email)
  WHERE email IS NOT NULL AND redeemed_at IS NULL AND revoked_at IS NULL;
-- P9.1 D8: an append-only record of access changes. It holds ids, roles and reasons, never a secret.
CREATE TABLE IF NOT EXISTS audit_log (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id     uuid NOT NULL REFERENCES orgs,
  actor      uuid REFERENCES users,
  action     text NOT NULL,
  target     text,
  detail     jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
-- P6.1: a base-image build in progress on one connection's account, so workers wait for it instead of starting a second. The row
-- is deleted when the build ends; one that is older than the build limit is dead and may be taken over.
CREATE TABLE IF NOT EXISTS image_builds (
  org_id     uuid NOT NULL REFERENCES orgs,
  provider   text NOT NULL,
  connection text NOT NULL,
  image      text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, provider, connection, image)
);
-- P12.1 D4, D5, D9: one connection per connector for a person (user_id set) or for the org (user_id null). A Firecrawl key is
-- sealed like the others. A GitHub connection holds its installation and the repositories chosen for it; no token is stored (D6).
CREATE TABLE IF NOT EXISTS connections (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL REFERENCES orgs,
  user_id         uuid REFERENCES users,
  connector       text NOT NULL,
  account         text NOT NULL DEFAULT '',
  sealed          bytea,
  installation_id bigint,
  repositories    jsonb,
  broken          text,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS connections_personal ON connections (org_id, user_id, connector, account) WHERE user_id IS NOT NULL;
-- The access a GitHub connection allows, chosen when it is connected. A token is never minted above it, and the App's own permissions cap it too.
ALTER TABLE connections ADD COLUMN IF NOT EXISTS access text NOT NULL DEFAULT 'read' CHECK (access IN ('read', 'write'));
CREATE UNIQUE INDEX IF NOT EXISTS connections_org ON connections (org_id, connector, account) WHERE user_id IS NULL;
-- P15.2 D8: a connection's details are its connector's, parsed by that connector's schema. A GitHub connection's installation and
-- repositories move into details; the old columns are only read here, by the backfill, and are dropped once every environment has run it.
ALTER TABLE connections ADD COLUMN IF NOT EXISTS details jsonb;
UPDATE connections SET details = jsonb_build_object('installation_id', installation_id, 'repositories', coalesce(repositories, '[]'::jsonb))
  WHERE details IS NULL AND installation_id IS NOT NULL;
-- P12.1 D3: a placeholder names its connector. A tool's placeholder also names the connection it is bound to and the scope its
-- token is minted with. The model's placeholders keep no provider column: their connector is the provider.
ALTER TABLE model_tokens ADD COLUMN IF NOT EXISTS connector text;
-- A placeholder minted before this column existed is for a turn that is ending; it is dropped, so its next request is refused.
DELETE FROM model_tokens WHERE connector IS NULL;
ALTER TABLE model_tokens ALTER COLUMN connector SET NOT NULL;
ALTER TABLE model_tokens DROP COLUMN IF EXISTS provider;
ALTER TABLE model_tokens ADD COLUMN IF NOT EXISTS connection_id uuid REFERENCES connections;
ALTER TABLE model_tokens ADD COLUMN IF NOT EXISTS scope jsonb;
-- P12.1 D11: one row of numbers per request through a tool connector. Model requests keep model_usage (P10.1 D10).
CREATE TABLE IF NOT EXISTS connector_usage (
  message_id uuid NOT NULL REFERENCES messages,
  connector  text NOT NULL,
  operation  text NOT NULL,
  repository text,
  status     integer NOT NULL,
  ttfb_ms    integer,
  total_ms   integer NOT NULL,
  bytes_in   integer NOT NULL,
  bytes_out  integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- P15.2 D8: a usage row's resource is what the connector names the request for (a repository, for GitHub). The old repository column is
-- backfilled into it; it is dropped with the connections' old columns.
ALTER TABLE connector_usage ADD COLUMN IF NOT EXISTS resource text;
UPDATE connector_usage SET resource = repository WHERE resource IS NULL AND repository IS NOT NULL;
-- P14.1 D11: the models a session may use, with the harness each one runs on. Exactly one enabled row is the default, and it is a
-- Claude Code model (D2). Seeded here, so a migration is how the table changes in v1.
CREATE TABLE IF NOT EXISTS models (
  id         text PRIMARY KEY,
  harness    text NOT NULL CHECK (harness IN ('claude-code', 'codex')),
  label      text NOT NULL,
  enabled    boolean NOT NULL DEFAULT true,
  is_default boolean NOT NULL DEFAULT false,
  CHECK (NOT is_default OR (enabled AND harness = 'claude-code'))
);
CREATE UNIQUE INDEX IF NOT EXISTS one_default_model ON models (is_default) WHERE is_default;
INSERT INTO models (id, harness, label, is_default) VALUES
  ('claude-sonnet-5-5', 'claude-code', 'Claude Sonnet 5.5', true),
  ('claude-opus-5-5', 'claude-code', 'Claude Opus 5.5', false),
  ('claude-haiku-5-5', 'claude-code', 'Claude Haiku 5.5', false),
  ('claude-fable-5-2', 'claude-code', 'Claude Fable 5.2', false),
  ('gpt-5-codex', 'codex', 'GPT-5 Codex', false)
ON CONFLICT (id) DO NOTHING;
-- P14.1 D3: the org's default sandbox provider, used by a session that names none. Null means none is set.
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS default_provider text;
-- P14.1 D1, D3, D8, D11: a session needs no automation and carries its model and sandbox from the moment it is made.
ALTER TABLE sessions ALTER COLUMN agent_version_id DROP NOT NULL;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS model text REFERENCES models;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS provider text;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS connection text;
-- D8: a session made before this phase keeps its automation's model (or the default), and its sandbox from the automation's block.
UPDATE sessions s SET model = coalesce(
  (SELECT m.id FROM agent_versions v JOIN models m ON m.id = v.canonical #>> '{run,model,id}'
     WHERE v.id = s.agent_version_id AND m.enabled),
  (SELECT id FROM models WHERE is_default))
  WHERE s.model IS NULL;
UPDATE sessions s SET provider = v.canonical #>> '{sandbox,provider}', connection = v.canonical #>> '{sandbox,connection}'
  FROM agent_versions v WHERE v.id = s.agent_version_id AND s.provider IS NULL AND s.machine_id IS NULL;
-- P16.1 D2: a device is one computer. Its token is stored as a hash and shown once. The connection of the same name holds the device id.
CREATE TABLE IF NOT EXISTS devices (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES orgs,
  name         text NOT NULL,
  token_hash   text NOT NULL UNIQUE,
  last_seen_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, name)
);
-- P16.1 D4: the command queue. A row is queued until a poll claims it, running until its result is posted, then done.
CREATE TABLE IF NOT EXISTS device_commands (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id  uuid NOT NULL REFERENCES devices ON DELETE CASCADE,
  command    text NOT NULL,
  state      text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'done')),
  exit       integer,
  stdout     text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS device_commands_queue ON device_commands (device_id, created_at) WHERE state = 'queued';
-- P17.1 D1, D3: a bot is a row its maker owns: a name, a harness and a model, all required, and no instructions. Edits change the row.
CREATE TABLE IF NOT EXISTS bots (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id     uuid NOT NULL REFERENCES orgs,
  user_id    uuid NOT NULL REFERENCES users,
  name       text NOT NULL,
  harness    text NOT NULL CHECK (harness IN ('claude-code', 'codex')),
  model      text NOT NULL REFERENCES models,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, name)
);
-- P17.1 D4: a bot has exactly one session, made by its first chat. A session with no bot leaves bot_id null.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS bot_id uuid REFERENCES bots;
CREATE UNIQUE INDEX IF NOT EXISTS one_session_per_bot ON sessions (bot_id) WHERE bot_id IS NOT NULL;
-- P17.2 D1: a note is one row. A person note has no bot; a bot note names its bot. `trusted` is false for a note written in an outside
-- turn (D6). A superseded or forgotten row is kept for audit and undo and is never searched. `replaces` links an edit to the note it replaced.
CREATE TABLE IF NOT EXISTS notes (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id            uuid NOT NULL REFERENCES orgs,
  user_id           uuid NOT NULL REFERENCES users,
  bot_id            uuid REFERENCES bots,
  text              text NOT NULL,
  trusted           boolean NOT NULL,
  status            text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'forgotten')),
  replaces          uuid REFERENCES notes,
  source_message_id uuid REFERENCES messages,
  created_at        timestamptz NOT NULL DEFAULT now(),
  search            tsvector GENERATED ALWAYS AS (to_tsvector('simple', text)) STORED
);
CREATE INDEX IF NOT EXISTS notes_search ON notes USING gin (search);
-- P17.2 D2: one row per finished turn. The person's message is indexed for recall (D5); the bot's reply is kept for session_search.
-- `files` holds the paths the turn's Write and Edit calls named (B-124).
CREATE TABLE IF NOT EXISTS conversations (
  message_id    uuid PRIMARY KEY REFERENCES messages,
  org_id        uuid NOT NULL REFERENCES orgs,
  session_id    uuid NOT NULL REFERENCES sessions,
  user_id       uuid REFERENCES users,
  bot_id        uuid REFERENCES bots,
  person_text   text NOT NULL,
  bot_text      text NOT NULL,
  tools         text[] NOT NULL DEFAULT '{}',
  files         text[] NOT NULL DEFAULT '{}',
  created_at    timestamptz NOT NULL DEFAULT now(),
  person_search tsvector GENERATED ALWAYS AS (to_tsvector('simple', person_text)) STORED
);
CREATE INDEX IF NOT EXISTS conversations_search ON conversations USING gin (person_search);
CREATE INDEX IF NOT EXISTS conversations_bot ON conversations (org_id, bot_id, user_id, created_at);
-- P17.2 D4: the snapshot a harness session's turns share, as {text, ids}. Rebuilt when the harness session starts over.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS memory_snapshot jsonb;
-- P17.3 D2: the context window in tokens, per model (B-121). A model with no size never rotates on usage.
ALTER TABLE models ADD COLUMN IF NOT EXISTS context_window integer;
UPDATE models SET context_window = 1000000 WHERE context_window IS NULL AND id IN ('claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5', 'claude-fable-5-2');
-- P17.3 D1, D2, D5: a session's context. `rotate` is set when the bot asks during a run; `checkpoint` is its note for the next epoch;
-- `brief` is the next epoch's opening, prepared when the epoch starts and sent once; `context_tokens` is the last model call's input.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS rotate boolean NOT NULL DEFAULT false;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS checkpoint text;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS brief text;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS context_tokens integer;
