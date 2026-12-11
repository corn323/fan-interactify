CREATE TABLE sessions_new (
  id TEXT PRIMARY KEY,
  tunnel_id TEXT UNIQUE,
  tunnel_name TEXT NOT NULL UNIQUE,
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

INSERT INTO sessions_new (
  id, tunnel_id, tunnel_name, hostname, dns_record_id, zone_id, secret_hash,
  status, created_at, expires_at, deleted_at, delete_attempts, last_error
)
SELECT
  id, tunnel_id, 'fan-interactify-' || id, hostname, dns_record_id, zone_id, secret_hash,
  status, created_at, expires_at, deleted_at, delete_attempts, last_error
FROM sessions;

DROP TABLE sessions;

ALTER TABLE sessions_new RENAME TO sessions;

CREATE INDEX IF NOT EXISTS sessions_status_expires ON sessions (status, expires_at);
