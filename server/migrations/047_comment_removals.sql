-- 047: comment deletions that arrive before the comment itself (webhook retries can come out of order).
-- A deletion is remembered here even when the comment isn't stored yet, so a late "add" never saves its text.
CREATE TABLE IF NOT EXISTS social_comment_removals (
  platform    TEXT NOT NULL,
  external_id TEXT NOT NULL,
  removed_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (platform, external_id)
);
CREATE INDEX IF NOT EXISTS social_comment_removals_time_idx ON social_comment_removals (removed_at);
