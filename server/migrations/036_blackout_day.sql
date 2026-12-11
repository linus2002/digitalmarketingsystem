-- An allowance to go out on a no-post date covers one day only: the Philippine date it was given for.
ALTER TABLE posts ADD COLUMN IF NOT EXISTS blackout_ok_day DATE;
UPDATE posts SET blackout_ok_day = (scheduled_at AT TIME ZONE 'Asia/Manila')::date
 WHERE blackout_ok AND blackout_ok_day IS NULL AND scheduled_at IS NOT NULL;
