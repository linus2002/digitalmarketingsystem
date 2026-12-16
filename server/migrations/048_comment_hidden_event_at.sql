-- 048: when the latest hide/unhide of a comment happened (on Facebook, or from here). Webhook retries can arrive out
-- of order, so an older hide or unhide is ignored once a newer one was applied.
ALTER TABLE social_comments ADD COLUMN IF NOT EXISTS hidden_event_at TIMESTAMPTZ;
