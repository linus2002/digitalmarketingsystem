-- 028: Instagram carousels and Stories.
-- extra_media_ids: more uploaded images after the post's main image (up to 10 in all). Instagram posts them as a
--   carousel (swipe through), Facebook as one post with several photos; other platforms use the first image.
-- ig_format: how the post goes to Instagram: 'feed' (a normal post or Reel) or 'story' (24 hours, no caption).

ALTER TABLE posts ADD COLUMN IF NOT EXISTS extra_media_ids INT[] NOT NULL DEFAULT '{}';
ALTER TABLE posts ADD COLUMN IF NOT EXISTS ig_format TEXT NOT NULL DEFAULT 'feed';
ALTER TABLE posts DROP CONSTRAINT IF EXISTS posts_ig_format_check;
ALTER TABLE posts ADD CONSTRAINT posts_ig_format_check CHECK (ig_format IN ('feed','story'));
CREATE INDEX IF NOT EXISTS posts_extra_media_idx ON posts USING GIN (extra_media_ids);
