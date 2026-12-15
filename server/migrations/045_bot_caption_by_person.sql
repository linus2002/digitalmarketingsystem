-- Whether a person wrote or edited a bot post's caption (not the Caption Bot or the Editor Bot on its own). The batch
-- check blocks links an AI made up, but only warns about links a person put in on purpose.
ALTER TABLE bot_items ADD COLUMN IF NOT EXISTS caption_by_person BOOLEAN NOT NULL DEFAULT false;
