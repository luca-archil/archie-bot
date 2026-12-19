-- A bot's persona. display_name: the name people see on a message (name stays what they type); personality and greeting
-- are written into its AGENTS.md with its job, which is its instructions. avatar_png: its picture, already re-encoded as
-- a 512x512 PNG; avatar_id: a random name for it that changes with each picture, served at /avatar/<id>.png.
-- The table refuses what the web code also refuses, so a bug there can't put bytes or odd text in.
ALTER TABLE bots ADD COLUMN display_name text CHECK (char_length(display_name) BETWEEN 1 AND 40 AND display_name !~ '[[:cntrl:]<>@:·]' AND display_name = btrim(display_name));
ALTER TABLE bots ADD COLUMN personality text CHECK (char_length(personality) <= 4000);
ALTER TABLE bots ADD COLUMN greeting text CHECK (char_length(greeting) <= 500 AND greeting !~ '[[:cntrl:]]');
ALTER TABLE bots ADD COLUMN avatar_id text CHECK (avatar_id ~ '^[a-f0-9]{32}$');
ALTER TABLE bots ADD COLUMN avatar_png bytea CHECK (octet_length(avatar_png) BETWEEN 1 AND 1048576);
ALTER TABLE bots ADD CONSTRAINT bots_avatar_pair CHECK ((avatar_id IS NULL) = (avatar_png IS NULL));
CREATE UNIQUE INDEX bots_avatar_id_key ON bots (avatar_id) WHERE avatar_id IS NOT NULL;
ALTER TABLE chores DROP CONSTRAINT chores_kind_check;
ALTER TABLE chores ADD CONSTRAINT chores_kind_check CHECK (kind IN ('new_bot', 'delete_bot', 'delete_user', 'edit_bot'));
