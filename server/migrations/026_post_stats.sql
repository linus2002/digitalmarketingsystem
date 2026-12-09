-- 026: how each posted item is doing on every platform (not only Facebook). One row per post target, refreshed by
-- the analytics sync from each platform's own API. A figure the platform doesn't give stays NULL ("–" on screen).

CREATE TABLE IF NOT EXISTS post_stats (
  target_id   INT PRIMARY KEY REFERENCES post_targets(id) ON DELETE CASCADE,
  platform    TEXT NOT NULL,
  views       BIGINT,
  reach       BIGINT,
  likes       BIGINT,
  comments    BIGINT,
  shares      BIGINT,
  saves       BIGINT,
  clicks      BIGINT,
  fetched_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS post_stats_platform_idx ON post_stats (platform);
