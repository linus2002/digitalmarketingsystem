-- Signing out ends only that one session (that browser), not the person's sessions on their other devices.
-- Each session token carries an id; signing out records it here until the token would have expired anyway.
CREATE TABLE IF NOT EXISTS revoked_sessions (
  jti TEXT PRIMARY KEY,
  user_id INTEGER,
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS revoked_sessions_expires_idx ON revoked_sessions (expires_at);
