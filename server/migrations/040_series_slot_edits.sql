-- 040: a recurring series remembers slots changed by hand, so changing the series doesn't undo them.
--
-- plan_slots.series_at: the time the series made the slot for, set when someone moves it. A moved slot is kept when the
--   series is changed, and the series never makes a second slot at the time it was moved from.
-- plan_slot_skips: series slots someone removed (the series' time for each), so the series doesn't put them back.
--   Times already past are cleared out by the retention job.

ALTER TABLE plan_slots ADD COLUMN IF NOT EXISTS series_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS plan_slot_skips (
  series_id  INT NOT NULL REFERENCES post_series(id) ON DELETE CASCADE,
  at         TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (series_id, at)
);
CREATE INDEX IF NOT EXISTS plan_slots_series_at_moved_idx ON plan_slots (series_id, series_at) WHERE series_at IS NOT NULL;
