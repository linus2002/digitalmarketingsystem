-- Looking up recent actions on one record (e.g. "asked the pharmaceutical team in the last hour") stays fast as the log grows.
CREATE INDEX IF NOT EXISTS audit_logs_entity_idx ON audit_logs (action, entity, entity_id, created_at DESC);
