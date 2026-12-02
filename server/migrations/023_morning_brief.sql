-- 023: the morning brief. One page a day (Philippine time): what's working, what's waiting on the team, and what to do
-- next. The numbers are worked out by code (stats). Each "next" action waits for a person: approving a post idea
-- hands it to the AI bots (a bot batch they write, check and schedule); nothing is posted without the usual approval.

CREATE TABLE IF NOT EXISTS briefs (
  id          SERIAL PRIMARY KEY,
  day         DATE NOT NULL UNIQUE,
  stats       JSONB NOT NULL,
  summary     JSONB NOT NULL,      -- { headline, working[], watch[] }
  actions     JSONB NOT NULL,      -- [{ id, kind: 'post'|'task', title, why, brief?, link?, status, decidedBy?, decidedAt? }]
  written_by  TEXT NOT NULL,       -- the AI model, or 'rules' when the AI wasn't available
  ai_error    TEXT,
  batch_id    INT REFERENCES bot_batches(id) ON DELETE SET NULL,
  created_by  INT REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
