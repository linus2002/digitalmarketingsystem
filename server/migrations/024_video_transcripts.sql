-- 024: the Caption Bot listens to videos. What's said in an uploaded video is transcribed on this computer
-- (whisper.cpp through ffmpeg) and kept with the video, so it's done once and reused by every post that uses it.
-- transcript: NULL = not listened to yet; '' = listened, nobody speaks (music only).
-- transcript_error: why the last attempt failed (the next caption tries again).

ALTER TABLE media ADD COLUMN IF NOT EXISTS transcript TEXT;
ALTER TABLE media ADD COLUMN IF NOT EXISTS transcript_lang TEXT;
ALTER TABLE media ADD COLUMN IF NOT EXISTS transcript_error TEXT;
ALTER TABLE media ADD COLUMN IF NOT EXISTS transcribed_at TIMESTAMPTZ;
