-- Who last changed a bot post's wording, so the two-person rule sees them once it becomes a post.
ALTER TABLE bot_items ADD COLUMN IF NOT EXISTS last_edited_by INT REFERENCES users(id) ON DELETE SET NULL;
