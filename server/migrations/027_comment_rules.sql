-- 027: automatic answers to comments. A rule matches words in a new comment ("price", "magkano", "available") and
-- answers in public, sends the approved private reply (which starts the inquiry assistant in the person's inbox, so
-- the comment becomes a lead), or both. Comments about prescriptions or medical topics are never answered
-- automatically: they stay in the inbox for the pharmaceutical team.
-- Also makes room for YouTube comments in the inbox.

CREATE TABLE IF NOT EXISTS comment_rules (
  id             SERIAL PRIMARY KEY,
  name           TEXT NOT NULL,
  keywords       TEXT[] NOT NULL,
  platforms      TEXT[] NOT NULL DEFAULT '{facebook,instagram}',
  public_reply   TEXT,
  private_reply  BOOLEAN NOT NULL DEFAULT false,
  enabled        BOOLEAN NOT NULL DEFAULT true,
  uses           INT NOT NULL DEFAULT 0,
  last_used_at   TIMESTAMPTZ,
  created_by     INT REFERENCES users(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (public_reply IS NOT NULL OR private_reply)
);

ALTER TABLE social_comments ADD COLUMN IF NOT EXISTS auto_rule_id INT REFERENCES comment_rules(id) ON DELETE SET NULL;
ALTER TABLE social_comments ADD COLUMN IF NOT EXISTS auto_note TEXT;

ALTER TABLE social_comments DROP CONSTRAINT IF EXISTS social_comments_platform_check;
ALTER TABLE social_comments ADD CONSTRAINT social_comments_platform_check CHECK (platform IN ('facebook','instagram','youtube'));
