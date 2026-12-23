-- The shared workspace. Plain SQL that SQLite and Postgres (so Supabase too) both accept: ids are
-- text made by the server, times are milliseconds, lists are JSON text. On Postgres only the last
-- table changes: use "seq BIGSERIAL PRIMARY KEY".

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  name_key      TEXT NOT NULL UNIQUE,          -- lower-case name, used to sign in
  password_hash TEXT NOT NULL,                 -- scrypt
  role          TEXT NOT NULL,                 -- owner | member
  share_key     INTEGER NOT NULL DEFAULT 0,    -- 1: my partner may use my key when running as me
  created_at    BIGINT NOT NULL,
  removed_at    BIGINT
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash   TEXT PRIMARY KEY,               -- sha-256 of the sign-in token
  user_id      TEXT NOT NULL REFERENCES users(id),
  device       TEXT NOT NULL,
  created_at   BIGINT NOT NULL,
  expires_at   BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS invites (
  code_hash   TEXT PRIMARY KEY,
  role        TEXT NOT NULL,
  created_by  TEXT REFERENCES users(id),
  created_at  BIGINT NOT NULL,
  expires_at  BIGINT NOT NULL,
  used_by     TEXT REFERENCES users(id)
);

-- One row per person, plus one with owner = 'workspace' for the shared key.
CREATE TABLE IF NOT EXISTS api_keys (
  owner       TEXT PRIMARY KEY,
  provider    TEXT NOT NULL,
  api         TEXT NOT NULL,                   -- openai | anthropic
  base_url    TEXT NOT NULL,
  model       TEXT NOT NULL,
  secret      TEXT NOT NULL,                   -- AES-256-GCM
  last4       TEXT NOT NULL,
  updated_by  TEXT NOT NULL REFERENCES users(id),
  updated_at  BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS workflows (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  description  TEXT NOT NULL,
  steps        TEXT NOT NULL,                  -- JSON: [{ name, prompt }]
  version      INTEGER NOT NULL,
  created_by   TEXT NOT NULL REFERENCES users(id),
  updated_by   TEXT NOT NULL REFERENCES users(id),
  created_at   BIGINT NOT NULL,
  updated_at   BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id            TEXT PRIMARY KEY,
  title         TEXT NOT NULL,
  prompt        TEXT NOT NULL,
  workflow_id   TEXT,                          -- kept after the workflow is deleted
  requested_by  TEXT NOT NULL REFERENCES users(id),
  executed_as   TEXT NOT NULL REFERENCES users(id),
  key_mode      TEXT NOT NULL,                 -- individual | shared | app (run in someone's own Kuro Code)
  source        TEXT NOT NULL,                 -- workspace | app
  files_access  INTEGER NOT NULL,              -- 1: may read and change the shared folder
  model         TEXT NOT NULL,
  host          TEXT NOT NULL,
  status        TEXT NOT NULL,                 -- queued | running | done | failed | cancelled
  error         TEXT,
  output        TEXT NOT NULL,
  steps         TEXT NOT NULL,                 -- JSON: [{ name, prompt, status, output, started_at, finished_at }]
  files         TEXT NOT NULL,                 -- JSON: [{ path, change, step }]
  filter_status TEXT NOT NULL,                 -- healthy | warning | fallback | unknown
  filter_notes  TEXT NOT NULL,                 -- JSON: list of warnings
  tokens_in     INTEGER NOT NULL,
  tokens_out    INTEGER NOT NULL,
  created_at    BIGINT NOT NULL,
  started_at    BIGINT,
  finished_at   BIGINT
);
CREATE INDEX IF NOT EXISTS runs_created ON runs (created_at);

-- The activity feed and the audit trail are the same rows. The server only ever adds to it.
CREATE TABLE IF NOT EXISTS activity (
  seq           INTEGER PRIMARY KEY,
  at            BIGINT NOT NULL,
  requested_by  TEXT,                          -- who did it (empty for the server itself)
  executed_as   TEXT,                          -- who it was done for
  action        TEXT NOT NULL,                 -- run.started, key.saved, member.joined ...
  target        TEXT,                          -- run, workflow or user id
  summary       TEXT NOT NULL,
  result        TEXT NOT NULL,                 -- ok | failed | denied | cancelled | warning
  detail        TEXT NOT NULL                  -- JSON
);

-- Kuro Code sessions people share. The conversation is in its own table so lists stay quick.
CREATE TABLE IF NOT EXISTS shared_sessions (
  id          TEXT PRIMARY KEY,
  owner       TEXT NOT NULL REFERENCES users(id),
  title       TEXT NOT NULL,
  rev         INTEGER NOT NULL,                -- goes up with every change; guards against overwriting
  hash        TEXT NOT NULL,                   -- of the conversation, so unchanged ones are not sent
  created_at  BIGINT NOT NULL,
  updated_at  BIGINT NOT NULL,
  updated_by  TEXT NOT NULL REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS shared_session_data (
  id    TEXT PRIMARY KEY,
  data  TEXT NOT NULL                          -- gzip, base64
);
