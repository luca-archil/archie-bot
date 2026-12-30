-- A disk that is on record here would be left without one, with somebody's files on it: those people's folders are deleted first.
DO $check$
BEGIN
  IF EXISTS (SELECT 1 FROM users WHERE shared_disk_id IS NOT NULL) THEN RAISE EXCEPTION 'shared folders are in use'; END IF;
END
$check$;
DROP TABLE shared_folder_bots;
DROP TABLE shared_folders;
ALTER TABLE users DROP COLUMN shared_disk_id;

-- account_deletion_finish as it was.
CREATE OR REPLACE FUNCTION account_deletion_finish(p_user uuid, p_chore uuid, p_claim uuid) RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
  IF NOT account_deletion_live(p_user, p_chore, p_claim) THEN RETURN 'not_live'; END IF;
  IF EXISTS (SELECT 1 FROM users u WHERE u.id = p_user AND (u.sandbox_id IS NOT NULL OR u.profile_disk_id IS NOT NULL OR u.home_disk_id IS NOT NULL))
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
