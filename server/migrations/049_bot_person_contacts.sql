-- 049: which links, emails and phone numbers in a bot post's caption a person typed (compared lower case, links without
-- https:// and www., phones as digits). The batch check only warns about these; ones the AI wrote still block, even
-- after a person edited other words. NULL: saved before this was recorded, so caption_by_person decides for the
-- whole caption, as before.
ALTER TABLE bot_items ADD COLUMN IF NOT EXISTS person_contacts JSONB;
UPDATE bot_items SET person_contacts='[]'::jsonb WHERE person_contacts IS NULL AND NOT caption_by_person;
-- New posts start with none.
ALTER TABLE bot_items ALTER COLUMN person_contacts SET DEFAULT '[]'::jsonb;
