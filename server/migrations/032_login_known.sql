-- 032: addresses each person has signed in from successfully (as a keyed hash, never the address itself), kept 90 days.
-- Sign-ins from a known address are exempt from the per-account ceiling, so someone guessing at an account from many
-- places at once can't lock its owner out of the computer they always use.
CREATE TABLE IF NOT EXISTS login_known (
  user_id    INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ip_hash    TEXT NOT NULL,
  last_seen  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, ip_hash)
);
