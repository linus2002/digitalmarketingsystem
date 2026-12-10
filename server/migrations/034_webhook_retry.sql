-- A delivery being handled isn't picked up again by the retry job meanwhile, and failures wait longer each time.
ALTER TABLE webhook_inbox ADD COLUMN IF NOT EXISTS next_try_at TIMESTAMPTZ NOT NULL DEFAULT now() + interval '2 minutes';
CREATE INDEX IF NOT EXISTS webhook_inbox_next_idx ON webhook_inbox (next_try_at) WHERE processed_at IS NULL;
