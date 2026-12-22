-- Back to the three routines of 0025, word for word, with the same rights.
DROP FUNCTION discord_apps_drop(uuid, uuid), discord_secret_reserve(uuid, uuid, text, integer), discord_secret_reserve(uuid, uuid, text), discord_app_attach(uuid, uuid, text, text, text, boolean, integer);

CREATE FUNCTION discord_apps_drop(p_user uuid, p_bot uuid) RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$
  WITH retire AS (
    UPDATE discord_secrets s SET state = 'retired' FROM bot_discord_apps b
     WHERE b.user_id = p_user AND (p_bot IS NULL OR b.bot_id = p_bot) AND b.status <> 'disabled' AND s.state = 'active' AND s.user_id = p_user
       AND s.ref = 'discord/' || b.user_id || '/' || b.bot_id || '/' || b.app_id || '/' || b.version RETURNING 1)
  UPDATE bot_discord_apps SET status = 'disabled', version = nextval('discord_app_generation'), updated_at = now()
   WHERE user_id = p_user AND ((p_bot IS NULL AND status <> 'disabled') OR bot_id = p_bot);
$f$;

-- The database allocates the generation and binds the reservation: the name is built here from the owner, bot, app and the generation
-- taken here, the owner and bot must exist and belong together, and the generation on record now (none: no app yet) is kept with the
-- reservation, for attach to check. No row comes back when the owner is going or the bot is not theirs.
CREATE FUNCTION discord_secret_reserve(p_user uuid, p_bot uuid, p_app text) RETURNS TABLE (gen integer, ref text)
LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE g integer; r text; w integer;
BEGIN
  PERFORM 1 FROM bots b JOIN users u ON u.id = b.user_id
   WHERE b.id = p_bot AND b.user_id = p_user AND b.deleted_at IS NULL AND u.deleting_at IS NULL FOR SHARE OF u;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT a.version INTO w FROM bot_discord_apps a WHERE a.bot_id = p_bot AND a.user_id = p_user;
  g := nextval('discord_app_generation');
  r := 'discord/' || p_user || '/' || p_bot || '/' || p_app || '/' || g;
  INSERT INTO discord_secrets (ref, user_id, state, replaces) VALUES (r, p_user, 'pending', w);
  RETURN QUERY SELECT g, r;
END
$f$;

-- The name of the new token is derived here from the owner, bot, app and generation (it must be the pending, open name that
-- discord_secret_reserve made for this owner). The generation it may replace is the one kept with that reservation, and the name it
-- replaces is derived from the row being replaced: the caller passes neither.
CREATE FUNCTION discord_app_attach(p_bot uuid, p_user uuid, p_app_id text, p_bot_user_id text, p_name text, p_public boolean,
  p_gen integer) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE
  n integer;
  seen integer;
  new_ref text := 'discord/' || p_user || '/' || p_bot || '/' || p_app_id || '/' || p_gen;
BEGIN
  SELECT s.replaces INTO seen FROM discord_secrets s WHERE s.ref = new_ref AND s.user_id = p_user AND s.state = 'pending' AND NOT s.closed FOR UPDATE;
  IF NOT FOUND THEN RETURN 0; END IF;
  IF seen IS NOT NULL THEN
    WITH prev AS (SELECT 'discord/' || user_id || '/' || bot_id || '/' || app_id || '/' || version AS ref FROM bot_discord_apps
          WHERE bot_id = p_bot AND user_id = p_user AND version = seen),
      done AS (UPDATE bot_discord_apps SET app_id = p_app_id, bot_user_id = p_bot_user_id, app_name = p_name, is_public = p_public, status = 'ok', told = false, sync_note = NULL,
          sync_profile = CASE WHEN app_id = p_app_id AND status <> 'disabled' THEN sync_profile ELSE false END,
          synced_name = CASE WHEN app_id = p_app_id THEN synced_name END, synced_avatar = CASE WHEN app_id = p_app_id THEN synced_avatar END,
          version = p_gen, updated_at = now() WHERE bot_id = p_bot AND user_id = p_user AND version = seen AND p_gen > seen
          AND EXISTS (SELECT 1 FROM users WHERE id = p_user AND deleting_at IS NULL) RETURNING 1),
      claim AS (UPDATE discord_secrets SET state = 'active' WHERE ref = new_ref AND user_id = p_user AND EXISTS (SELECT 1 FROM done)),
      old AS (UPDATE discord_secrets SET state = 'retired' WHERE user_id = p_user AND ref = (SELECT ref FROM prev) AND ref <> new_ref AND EXISTS (SELECT 1 FROM done) RETURNING 1)
    SELECT count(*)::int INTO n FROM done;
  ELSE
    WITH done AS (INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, is_public, version)
          SELECT b.id, b.user_id, p_app_id, p_bot_user_id, p_name, p_public, p_gen FROM bots b JOIN users u ON u.id = b.user_id
          WHERE b.id = p_bot AND b.user_id = p_user AND b.deleted_at IS NULL AND u.deleting_at IS NULL
          ON CONFLICT (bot_id) DO NOTHING RETURNING 1),
      claim AS (UPDATE discord_secrets SET state = 'active' WHERE ref = new_ref AND user_id = p_user AND EXISTS (SELECT 1 FROM done))
    SELECT count(*)::int INTO n FROM done;
  END IF;
  RETURN n;
END
$f$;

DO $down$
DECLARE s text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.discord_apps_drop(uuid, uuid) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.discord_apps_drop(uuid, uuid) FROM PUBLIC', s);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_apps_drop(uuid, uuid) TO %I', s, 'archie_web');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_apps_drop(uuid, uuid) TO %I', s, 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.discord_secret_reserve(uuid, uuid, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.discord_secret_reserve(uuid, uuid, text) FROM PUBLIC', s);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_secret_reserve(uuid, uuid, text) TO %I', s, 'archie_web');
  EXECUTE format('ALTER FUNCTION %I.discord_app_attach(uuid, uuid, text, text, text, boolean, integer) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.discord_app_attach(uuid, uuid, text, text, text, boolean, integer) FROM PUBLIC', s);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.discord_app_attach(uuid, uuid, text, text, text, boolean, integer) TO %I', s, 'archie_web');
END
$down$;
ALTER TABLE discord_secrets DROP COLUMN unlinks;
DROP TABLE discord_unlinks;
