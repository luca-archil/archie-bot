DELETE FROM chores WHERE kind = 'edit_bot';
ALTER TABLE chores DROP CONSTRAINT chores_kind_check;
ALTER TABLE chores ADD CONSTRAINT chores_kind_check CHECK (kind IN ('new_bot', 'delete_bot', 'delete_user'));
DROP INDEX bots_avatar_id_key;
ALTER TABLE bots DROP CONSTRAINT bots_avatar_pair;
ALTER TABLE bots DROP COLUMN avatar_png, DROP COLUMN avatar_id, DROP COLUMN greeting, DROP COLUMN personality, DROP COLUMN display_name;
