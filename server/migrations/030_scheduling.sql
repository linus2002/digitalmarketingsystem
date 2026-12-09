-- 030: scheduling for the year ahead.
--
-- calendar_events: dates the team adds to the calendar. kind 'blackout' is a no-post date range (Holy Week, election
--   day, mourning): the publisher holds any post due inside one unless someone allowed it for that post. The built-in
--   health-awareness days, Philippine holidays and paydays are worked out in code (services/schedule.ts), not stored.
--   yearly: the same dates every year (only the month and day are used).
-- plan_slots: a reserved place on the calendar ("Oncology post, Thu 12 Mar 1 PM") before the post exists. A slot is
--   filled when a post is written for it (post_id). Series make them on their own.
-- post_series: a recurring slot ("every Monday 9 AM: Medicine Myth Monday"), until end_day or until stopped.
-- calendar_reminders: one row per reminder already sent (an awareness date coming up with nothing planned), so each
--   one goes out once.

CREATE TABLE IF NOT EXISTS calendar_events (
  id          SERIAL PRIMARY KEY,
  title       TEXT NOT NULL,
  kind        TEXT NOT NULL DEFAULT 'custom' CHECK (kind IN ('health','holiday','season','custom','blackout')),
  start_day   DATE NOT NULL,
  end_day     DATE NOT NULL,
  yearly      BOOLEAN NOT NULL DEFAULT false,
  note        TEXT,
  created_by  INT REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (end_day >= start_day)
);
CREATE INDEX IF NOT EXISTS calendar_events_days_idx ON calendar_events (start_day, end_day);

CREATE TABLE IF NOT EXISTS post_series (
  id              SERIAL PRIMARY KEY,
  name            TEXT NOT NULL,
  topic           TEXT,
  message         TEXT,
  hashtags        TEXT[] NOT NULL DEFAULT '{}',
  platforms       TEXT[] NOT NULL DEFAULT '{facebook}',
  weekdays        INT[] NOT NULL,                 -- 0 = Sunday … 6 = Saturday (Philippine days)
  time_of_day     TEXT NOT NULL,                  -- 'HH:MM', Philippine time
  every_weeks     INT NOT NULL DEFAULT 1 CHECK (every_weeks BETWEEN 1 AND 8),
  start_day       DATE NOT NULL,
  end_day         DATE,
  campaign_id     INT REFERENCES campaigns(id) ON DELETE SET NULL,
  active          BOOLEAN NOT NULL DEFAULT true,
  generated_until DATE,
  created_by      INT REFERENCES users(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS plan_slots (
  id          SERIAL PRIMARY KEY,
  at          TIMESTAMPTZ NOT NULL,
  topic       TEXT NOT NULL,
  note        TEXT,
  platforms   TEXT[] NOT NULL DEFAULT '{}',
  campaign_id INT REFERENCES campaigns(id) ON DELETE SET NULL,
  series_id   INT REFERENCES post_series(id) ON DELETE CASCADE,
  post_id     INT REFERENCES posts(id) ON DELETE SET NULL,
  created_by  INT REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS plan_slots_at_idx ON plan_slots (at);
CREATE UNIQUE INDEX IF NOT EXISTS plan_slots_series_at_idx ON plan_slots (series_id, at) WHERE series_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS calendar_reminders (
  key      TEXT PRIMARY KEY,
  sent_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Posts:
-- expires_at: when a promotion ends. Before it's out, the post is cancelled; once out, it's taken down from Facebook
--   and the team is told to remove it from the other platforms (they can't be removed automatically). expired_at: done.
-- blackout_ok: someone who can approve allowed this post to go out on a no-post date.
-- deadline_reminded_at / deadline_missed_at: the approval-deadline reminder (48 hours before) and the "not approved in
--   time" notice (2 hours before) for a post with a planned time that isn't scheduled yet. Cleared when the time moves.
ALTER TABLE posts ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS expired_at TIMESTAMPTZ;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS blackout_ok BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS deadline_reminded_at TIMESTAMPTZ;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS deadline_missed_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS posts_expires_idx ON posts (expires_at) WHERE expires_at IS NOT NULL AND expired_at IS NULL;

-- A platform's own time, when it differs from the post's (Facebook at 1 PM, LinkedIn at 8 AM). NULL: the post's time.
ALTER TABLE post_targets ADD COLUMN IF NOT EXISTS scheduled_at TIMESTAMPTZ;
