-- A bot's persona. display_name: the name people see on a message (name stays what they type); icon (0014) is its avatar;
-- personality and greeting are written into its AGENTS.md with its job, which is its instructions.
ALTER TABLE bots ADD COLUMN display_name text CHECK (char_length(display_name) BETWEEN 1 AND 40);
ALTER TABLE bots ADD COLUMN personality text CHECK (char_length(personality) <= 1000);
ALTER TABLE bots ADD COLUMN greeting text CHECK (char_length(greeting) <= 300);
ALTER TABLE chores DROP CONSTRAINT chores_kind_check;
ALTER TABLE chores ADD CONSTRAINT chores_kind_check CHECK (kind IN ('new_bot', 'delete_bot', 'delete_user', 'edit_bot'));
