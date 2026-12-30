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

-- An account isn't gone while this disk is on record: account_deletion_finish as before, and it looks at that too.
CREATE OR REPLACE FUNCTION account_deletion_finish(p_user uuid, p_chore uuid, p_claim uuid) RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
  IF NOT account_deletion_live(p_user, p_chore, p_claim) THEN RETURN 'not_live'; END IF;
  IF EXISTS (SELECT 1 FROM users u WHERE u.id = p_user AND (u.sandbox_id IS NOT NULL OR u.profile_disk_id IS NOT NULL OR u.home_disk_id IS NOT NULL OR u.shared_disk_id IS NOT NULL))
    OR EXISTS (SELECT 1 FROM bots b WHERE b.user_id = p_user AND b.disk_id IS NOT NULL)
    OR EXISTS (SELECT 1 FROM run_launches r WHERE r.user_id = p_user)
    OR EXISTS (SELECT 1 FROM user_locks l WHERE l.user_id = p_user AND (l.busy_id IS NOT NULL OR l.change_until > clock_timestamp()
      OR EXISTS (SELECT 1 FROM jsonb_each(l.runs) r WHERE (r.value)::numeric > extract(epoch FROM clock_timestamp()) * 1000)))
  THEN RETURN 'resources'; END IF;
  IF EXISTS (SELECT 1 FROM chores c WHERE c.id = p_chore AND c.cleanup_listed_at IS NULL)
    OR EXISTS (SELECT 1 FROM connection_secrets s WHERE s.user_id = p_user)
    OR EXISTS (SELECT 1 FROM discord_secrets s WHERE s.user_id = p_user)
    OR EXISTS (SELECT 1 FROM bot_discord_apps a WHERE a.user_id = p_user AND a.status <> 'disabled')
  THEN RETURN 'secrets'; END IF;
  IF EXISTS (SELECT 1 FROM gateway_copy_ack g WHERE p_user = ANY (g.holds)) THEN RETURN 'copy'; END IF;
  DELETE FROM connect_links l USING identities i
    WHERE i.user_id = p_user AND (l.surface, l.workspace_id, l.external_user_id) = (i.surface, i.workspace_id, i.external_user_id);
  DELETE FROM users WHERE id = p_user;
  RETURN 'gone';
END
$f$;
DO $grants$
DECLARE
  s text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.account_deletion_finish(uuid, uuid, uuid) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.account_deletion_finish(uuid, uuid, uuid) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.account_deletion_finish(uuid, uuid, uuid) TO %I', s, 'archie_worker');
END
$grants$;
