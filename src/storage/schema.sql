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
