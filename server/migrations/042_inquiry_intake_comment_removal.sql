-- 042: website inquiry intake, removed comments, auto-reply compliance flag, "AI busy" for trend scans.

-- Website form: the same person sending the same question again within a day gets the first reference instead of a
-- new inquiry. A keyed hash of contact + question, cleared after two days.
ALTER TABLE leads ADD COLUMN IF NOT EXISTS submit_hash TEXT;
CREATE INDEX IF NOT EXISTS leads_submit_hash_idx ON leads (submit_hash) WHERE submit_hash IS NOT NULL;
-- When administrators were told that nobody could take this inquiry (so they're told once).
ALTER TABLE leads ADD COLUMN IF NOT EXISTS unassigned_alert_at TIMESTAMPTZ;

-- A comment deleted on Facebook or Instagram: its text and author are cleared here too.
ALTER TABLE social_comments ADD COLUMN IF NOT EXISTS removed_at TIMESTAMPTZ;

-- Why an auto-reply rule stopped answering (its wording fails today's compliance check).
ALTER TABLE comment_rules ADD COLUMN IF NOT EXISTS compliance_issue TEXT;

-- Trend scans: "busy" when another AI summary was already running, so the summaries come with the next scan.
ALTER TABLE trend_snapshots DROP CONSTRAINT IF EXISTS trend_snapshots_ai_status_check;
ALTER TABLE trend_snapshots ADD CONSTRAINT trend_snapshots_ai_status_check CHECK (ai_status IN ('off','pending','done','failed','busy'));
