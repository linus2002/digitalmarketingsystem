-- 050: what a Rewrite (POST /bots/items/:id/caption) replaced, kept on the server so Undo can put back who wrote the
-- caption (a person or the Caption Bot), which links in it a person typed, and who last changed its wording (the
-- two-person rule) without trusting the browser for any of it. Undo applies only while prev_saved_at is set, the
-- caption is still the rewritten one, and the caption sent back is the saved previous one. Any other change to the
-- caption clears prev_saved_at.
ALTER TABLE bot_items ADD COLUMN IF NOT EXISTS prev_caption TEXT;
ALTER TABLE bot_items ADD COLUMN IF NOT EXISTS prev_by_person BOOLEAN;
ALTER TABLE bot_items ADD COLUMN IF NOT EXISTS prev_person_contacts JSONB;
ALTER TABLE bot_items ADD COLUMN IF NOT EXISTS prev_last_edited_by INT REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE bot_items ADD COLUMN IF NOT EXISTS prev_saved_at TIMESTAMPTZ;
