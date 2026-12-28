-- The Monday email of the weekly digest: when it went out, to how many people, and why it failed if it did.
-- email_claimed_at keeps two server copies from sending the same digest at once; a claim older than 15 minutes
-- (a server that stopped mid-send) can be taken over. After 3 failed tries it stops and admins are told once.
ALTER TABLE digests
  ADD COLUMN IF NOT EXISTS emailed_at timestamptz,
  ADD COLUMN IF NOT EXISTS email_sent_to integer,
  ADD COLUMN IF NOT EXISTS email_error text,
  ADD COLUMN IF NOT EXISTS email_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS email_claimed_at timestamptz;
