-- Folders several of a person's bots work in. The files are on one disk of that person's (users.shared_disk_id), in a folder named by
-- the id here. deleted_at: no run gets it any more, and its files are being deleted; the row goes once they are.
ALTER TABLE users ADD COLUMN shared_disk_id text UNIQUE;
CREATE TABLE shared_folders (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name       text NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9-]{0,29}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  UNIQUE (id, user_id)
);
CREATE UNIQUE INDEX shared_folders_name_idx ON shared_folders (user_id, name) WHERE deleted_at IS NULL;
-- Which bots may use it: only bots of the same person.
CREATE TABLE shared_folder_bots (
  folder_id uuid NOT NULL,
  bot_id    uuid NOT NULL,
  user_id   uuid NOT NULL,
  PRIMARY KEY (folder_id, bot_id),
  FOREIGN KEY (folder_id, user_id) REFERENCES shared_folders (id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (bot_id, user_id) REFERENCES bots (id, user_id) ON DELETE CASCADE
);
CREATE INDEX shared_folder_bots_bot_idx ON shared_folder_bots (bot_id);

-- The rights runtime.js gives. The worker reads them, and forgets the disk when an account is deleted.
DO $rights$
DECLARE s text := current_schema();
BEGIN
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I.shared_folders TO archie_web', s);
  EXECUTE format('GRANT SELECT, INSERT, DELETE ON %I.shared_folder_bots TO archie_web', s);
  EXECUTE format('GRANT SELECT ON %I.shared_folders, %I.shared_folder_bots TO archie_worker', s, s);
  EXECUTE format('GRANT UPDATE (shared_disk_id) ON %I.users TO archie_worker', s);
END
$rights$;
