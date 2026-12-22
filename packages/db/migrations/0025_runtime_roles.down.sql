-- The group roles are shared by every schema in the cluster, so they stay; their rights in this schema, and the routines, go.
DROP FUNCTION discord_apps_drop(uuid, uuid), discord_secret_reserve(uuid, uuid, text), discord_secret_abandon(uuid, text), discord_secrets_close(uuid, integer), discord_secrets_close_user(uuid), discord_secrets_finish(uuid, text[]), discord_app_attach(uuid, uuid, text, text, text, boolean, integer), discord_app_sync_profile(uuid, uuid, boolean), discord_app_mark_broken(uuid, integer), discord_app_mark_told(uuid, integer), discord_app_synced_avatar(uuid, integer, text), discord_app_synced_name(uuid, integer, text), discord_app_sync_note(uuid, integer, text);
DO $down$
DECLARE s text := current_schema(); r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['archie_gateway', 'archie_web', 'archie_worker'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM %I', s, r);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM %I', s, r);
      EXECUTE format('REVOKE ALL ON SCHEMA %I FROM %I', s, r);
    END IF;
  END LOOP;
END
$down$;
ALTER TABLE discord_secrets DROP COLUMN replaces;
