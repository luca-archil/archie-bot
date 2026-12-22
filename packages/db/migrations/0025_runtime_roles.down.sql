-- The group roles are shared by every schema in the cluster, so they stay; their rights in this schema, and the routines, go.
DROP FUNCTION discord_apps_drop(uuid, uuid), discord_secret_reserve(uuid, text), discord_secret_abandon(text), discord_secrets_close(uuid, integer), discord_secrets_close_user(uuid), discord_secrets_finish(uuid, text[]), discord_app_attach(uuid, uuid, text, text, text, boolean, integer, integer, text, text), discord_app_sync_profile(uuid, uuid, boolean);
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
