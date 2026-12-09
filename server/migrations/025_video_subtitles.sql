-- 025: burned-in subtitles. Most people watch social videos with the sound off, so a video can carry what's said
-- in it as on-screen text, written into the picture (works on every platform, nothing for the viewer to turn on).
-- transcript_segments: what whisper heard, with timings ([{start,end,text}] in ms); NULL for videos listened to
--   before this existed (listening again adds them).
-- subtitles: the team's edited lines (same shape); NULL = use transcript_segments as they are.
-- subtitles_on: posts using this video get the subtitled copy.
-- subs_storage_name / subs_hash: the subtitled copy on disk and which lines + style it was made from.

ALTER TABLE media ADD COLUMN IF NOT EXISTS transcript_segments JSONB;
ALTER TABLE media ADD COLUMN IF NOT EXISTS subtitles JSONB;
ALTER TABLE media ADD COLUMN IF NOT EXISTS subtitles_on BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE media ADD COLUMN IF NOT EXISTS subtitle_style TEXT NOT NULL DEFAULT 'classic';
ALTER TABLE media ADD COLUMN IF NOT EXISTS subs_storage_name TEXT;
ALTER TABLE media ADD COLUMN IF NOT EXISTS subs_hash TEXT;
ALTER TABLE media ADD COLUMN IF NOT EXISTS subs_error TEXT;
