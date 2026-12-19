DELETE FROM chores WHERE kind = 'edit_bot';
ALTER TABLE chores DROP CONSTRAINT chores_kind_check;
ALTER TABLE chores ADD CONSTRAINT chores_kind_check CHECK (kind IN ('new_bot', 'delete_bot', 'delete_user'));
ALTER TABLE bots DROP COLUMN greeting;
ALTER TABLE bots DROP COLUMN personality;
ALTER TABLE bots DROP COLUMN display_name;
