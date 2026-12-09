-- 029: content tools.
-- captions: a different caption for some platforms ({"twitter": "...", "linkedin": "..."}); platforms not listed
--   get the post's own text and hashtags.
-- ab_group / ab_label: two versions of the same post (A and B) with different captions, compared by results.
-- evergreen: a post worth posting again. Every evergreen_days after it last went out, a fresh copy is made as a
--   draft (it still goes through review). last_recycled_at: when the last copy was made. recycled_from: the original.

ALTER TABLE posts ADD COLUMN IF NOT EXISTS captions JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS ab_group TEXT;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS ab_label TEXT;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS evergreen BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS evergreen_days INT NOT NULL DEFAULT 60;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS last_recycled_at TIMESTAMPTZ;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS recycled_from INT REFERENCES posts(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS posts_ab_group_idx ON posts (ab_group) WHERE ab_group IS NOT NULL;
CREATE INDEX IF NOT EXISTS posts_evergreen_idx ON posts (evergreen) WHERE evergreen;

-- Saved hashtag groups, reused across posts.
CREATE TABLE IF NOT EXISTS hashtag_sets (
  id          SERIAL PRIMARY KEY,
  name        TEXT NOT NULL,
  tags        TEXT[] NOT NULL,
  uses        INT NOT NULL DEFAULT 0,
  created_by  INT REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Videos made from another video (other shapes, short clips), so the library shows where they came from.
ALTER TABLE media ADD COLUMN IF NOT EXISTS derived_from INT REFERENCES media(id) ON DELETE SET NULL;
ALTER TABLE media ADD COLUMN IF NOT EXISTS derived_kind TEXT;
