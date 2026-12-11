CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  tunnel_id TEXT NOT NULL UNIQUE,
  hostname TEXT NOT NULL UNIQUE,
  dns_record_id TEXT,
  zone_id TEXT,
  secret_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'provisioning',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  deleted_at INTEGER,
  delete_attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);

CREATE INDEX IF NOT EXISTS sessions_status_expires ON sessions (status, expires_at);

CREATE TABLE IF NOT EXISTS daily_usage (
  day TEXT PRIMARY KEY,
  requests INTEGER NOT NULL DEFAULT 0,
  created INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS quota_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  active INTEGER NOT NULL DEFAULT 0
);

INSERT INTO quota_state (id, active) VALUES (1, 0)
ON CONFLICT(id) DO NOTHING;

CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS rate_limits_window ON rate_limits (window_start);
