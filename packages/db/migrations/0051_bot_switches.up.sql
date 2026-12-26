-- What a bot's switches are set to, for the form its owner opens in chat: on, off, or for the two with a level that level. An app the bot doesn't have is null.
-- gen is the installation. No row's worth for a bot that is not theirs: null.
CREATE FUNCTION bot_switches(p_user uuid, p_bot uuid) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT jsonb_build_object(
    'read_channels', CASE WHEN b.read_channels THEN 'on' ELSE 'off' END, 'web_search', CASE WHEN 'web_search' = ANY (b.guest_tools) THEN 'on' ELSE 'off' END,
    'slack', (SELECT jsonb_build_object('gen', a.version, 'channels', CASE WHEN a.channels THEN 'on' ELSE 'off' END,
      'guests', CASE WHEN a.guests THEN a.guests_level ELSE 'off' END, 'joins', CASE WHEN a.joins THEN a.joins_level ELSE 'off' END)
      FROM bot_slack_apps a WHERE a.bot_id = b.id AND a.user_id = b.user_id AND a.status <> 'disabled'),
    'discord', (SELECT jsonb_build_object('gen', a.version, 
      'guests', CASE WHEN a.guests THEN a.guests_level ELSE 'off' END, 'joins', CASE WHEN a.joins THEN a.joins_level ELSE 'off' END)
      FROM bot_discord_apps a WHERE a.bot_id = b.id AND a.user_id = b.user_id AND a.status <> 'disabled'))
  FROM bots b JOIN users u ON u.id = b.user_id AND u.deleting_at IS NULL
  WHERE b.id = p_bot AND b.user_id = p_user AND b.deleted_at IS NULL AND b.ready_at IS NOT NULL;
$f$;
-- Sets them as that form was sent, all or none, through the routines the owner's page uses. p_changes: [{ app: 'slack'|'discord'|null, gen, name, was, to }], in the order
-- to do them. One that is neither as the form showed it (was) nor as wanted already, or an app that was replaced, changes nothing. done, changed or gone.
CREATE FUNCTION bot_switches_set(p_user uuid, p_bot uuid, p_changes jsonb) RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE c jsonb; is_now jsonb; cur text; n int;
BEGIN
  PERFORM 1 FROM bot_slack_apps a WHERE a.bot_id = p_bot AND a.user_id = p_user FOR UPDATE;
  PERFORM 1 FROM bot_discord_apps a WHERE a.bot_id = p_bot AND a.user_id = p_user FOR UPDATE;
  PERFORM 1 FROM bots b WHERE b.id = p_bot AND b.user_id = p_user FOR UPDATE;
  is_now := bot_switches(p_user, p_bot);
  IF is_now IS NULL THEN RETURN 'gone'; END IF;
  FOR c IN SELECT * FROM jsonb_array_elements(p_changes) LOOP
    cur := CASE WHEN c->>'app' IS NULL THEN is_now ELSE is_now->(c->>'app') END->>(c->>'name');
    IF (cur IN (c->>'was', c->>'to')) IS NOT TRUE OR (c->>'app' IS NOT NULL AND (is_now->(c->>'app')->>'gen' = c->>'gen') IS NOT TRUE) THEN RETURN 'changed'; END IF;
  END LOOP;
  BEGIN
    FOR c IN SELECT * FROM jsonb_array_elements(p_changes) LOOP
      cur := CASE WHEN c->>'app' IS NULL THEN is_now ELSE is_now->(c->>'app') END->>(c->>'name');
      n := 1;
      IF cur <> c->>'to' THEN
        CASE concat_ws(' ', c->>'app', c->>'name')
        WHEN 'slack channels' THEN n := slack_app_channels(p_user, p_bot, (c->>'gen')::int, (c->>'to')::boolean);
        WHEN 'slack guests' THEN
          n := CASE WHEN c->>'to' = 'off' THEN 1 ELSE slack_app_level(p_user, p_bot, (c->>'gen')::int, 'guests', c->>'to') END;
          IF n = 1 AND 'off' IN (cur, c->>'to') THEN n := slack_app_guests(p_user, p_bot, (c->>'gen')::int, c->>'to' <> 'off'); END IF;
        WHEN 'slack joins' THEN
          n := CASE WHEN c->>'to' = 'off' THEN 1 ELSE slack_app_level(p_user, p_bot, (c->>'gen')::int, 'joins', c->>'to') END;
          IF n = 1 AND 'off' IN (cur, c->>'to') THEN n := slack_app_joins(p_user, p_bot, (c->>'gen')::int, c->>'to' <> 'off'); END IF;
        WHEN 'discord guests' THEN
          n := CASE WHEN c->>'to' = 'off' THEN 1 ELSE discord_app_level(p_user, p_bot, (c->>'gen')::int, 'guests', c->>'to') END;
          IF n = 1 AND 'off' IN (cur, c->>'to') THEN n := discord_app_guests(p_user, p_bot, (c->>'gen')::int, c->>'to' <> 'off'); END IF;
        WHEN 'discord joins' THEN
          n := CASE WHEN c->>'to' = 'off' THEN 1 ELSE discord_app_level(p_user, p_bot, (c->>'gen')::int, 'joins', c->>'to') END;
          IF n = 1 AND 'off' IN (cur, c->>'to') THEN n := discord_app_joins(p_user, p_bot, (c->>'gen')::int, c->>'to' <> 'off'); END IF;
        WHEN 'read_channels' THEN UPDATE bots SET read_channels = (c->>'to')::boolean WHERE id = p_bot;
        WHEN 'web_search' THEN UPDATE bots SET guest_tools_rev = guest_tools_rev + ('web_search' = ANY (guest_tools) AND NOT (c->>'to')::boolean)::int,
          guest_tools = array_remove(guest_tools, 'web_search') || CASE WHEN (c->>'to')::boolean THEN ARRAY['web_search'] ELSE '{}' END WHERE id = p_bot;
        END CASE;
      END IF;
      IF n IS DISTINCT FROM 1 THEN RAISE EXCEPTION USING ERRCODE = 'AR409', MESSAGE = 'changed since'; END IF;
    END LOOP;
  EXCEPTION WHEN SQLSTATE 'AR409' THEN RETURN 'changed';
  END;
  RETURN 'done';
END
$f$;

DO $grants$
DECLARE
  s text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.bot_switches(uuid, uuid) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.bot_switches(uuid, uuid) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.bot_switches(uuid, uuid) TO %I', s, 'archie_gateway');
  EXECUTE format('ALTER FUNCTION %I.bot_switches_set(uuid, uuid, jsonb) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.bot_switches_set(uuid, uuid, jsonb) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.bot_switches_set(uuid, uuid, jsonb) TO %I', s, 'archie_gateway');
END
$grants$;
