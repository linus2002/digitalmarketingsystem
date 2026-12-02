-- 022: Thumbnail Bot. An uploaded video can have a cover image: a frame the bot picked from the video, or an image
-- the user uploaded. The cover belongs to the video, so it goes with it into every post and bot batch item.
-- cover_time_ms: where in the video the frame was taken (TikTok can only use a frame of the video itself).
-- NULL when the cover is an uploaded image.

ALTER TABLE media ADD COLUMN IF NOT EXISTS cover_media_id INT REFERENCES media(id) ON DELETE SET NULL;
ALTER TABLE media ADD COLUMN IF NOT EXISTS cover_time_ms INT CHECK (cover_time_ms IS NULL OR cover_time_ms >= 0);
ALTER TABLE media ADD COLUMN IF NOT EXISTS cover_by_bot BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS media_cover_idx ON media (cover_media_id) WHERE cover_media_id IS NOT NULL;

-- The Thumbnail Bot logs its work like the other bots.
ALTER TABLE bot_activity DROP CONSTRAINT IF EXISTS bot_activity_bot_check;
ALTER TABLE bot_activity ADD CONSTRAINT bot_activity_bot_check CHECK (bot IN ('caption','style','scheduler','checker','posting','editor','thumbnail'));
ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_bot_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_bot_check CHECK (bot IS NULL OR bot IN ('caption','style','scheduler','checker','posting','editor','thumbnail'));
