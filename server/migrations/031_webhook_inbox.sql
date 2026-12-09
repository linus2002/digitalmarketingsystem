-- 031: Meta webhook deliveries are saved before they're answered, so a restart mid-processing loses nothing: anything
-- not marked processed is handled again by the background job (messages are de-duplicated by their message id).
-- Kept for 7 days.
CREATE TABLE IF NOT EXISTS webhook_inbox (
  id            BIGSERIAL PRIMARY KEY,
  body          TEXT NOT NULL,
  received_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at  TIMESTAMPTZ,
  attempts      INT NOT NULL DEFAULT 0,
  error         TEXT
);
CREATE INDEX IF NOT EXISTS webhook_inbox_pending_idx ON webhook_inbox (received_at) WHERE processed_at IS NULL;
