-- A bot that wakes when an email comes in, somebody asks its owner for a review, or a meeting is near (packages/triggers/src/events.js).
-- What was there at the last look is kept as for a watched page: triggers.last_text, here only ids.
ALTER TABLE triggers DROP CONSTRAINT triggers_kind_check, ADD CONSTRAINT triggers_kind_check CHECK (kind IN ('message', 'schedule', 'task', 'watch', 'hook', 'event'));
ALTER TABLE runs DROP CONSTRAINT runs_trigger_kind_check, ADD CONSTRAINT runs_trigger_kind_check CHECK (trigger_kind IN ('message', 'schedule', 'task', 'watch', 'hook', 'event'));

-- What was found is there only until its run is over, however that ends. What the owner asked for stays, for the feed.
CREATE FUNCTION event_news_over() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $f$ BEGIN NEW.event := NEW.event - 'news'; RETURN NEW; END $f$;
CREATE TRIGGER event_news_over BEFORE UPDATE ON runs FOR EACH ROW WHEN (NEW.trigger_kind = 'event' AND NEW.status NOT IN ('queued', 'running')) EXECUTE FUNCTION event_news_over();

-- Allow counts them again (askedFewLooksSql in packages/db/src/asked-wakes.js).
CREATE OR REPLACE FUNCTION asked_changes_press(p_user uuid, p_id uuid, p_yes boolean, p_surface text, p_workspace text, p_actor text, p_channel text, p_message text)
RETURNS TABLE (status text, says text, bot text) LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE a record; c jsonb; came text; ok boolean; was text; n int;
BEGIN
  -- The owner first and then the card, as Try it now does and as an account's deletion takes them: the other way round two could wait for each other.
  PERFORM 1 FROM users u WHERE u.id = p_user FOR NO KEY UPDATE;
  SELECT * INTO a FROM asked_changes x WHERE x.id = p_id AND x.user_id = p_user
      AND x.card_surface = p_surface AND x.card_workspace = p_workspace AND x.card_actor = p_actor AND x.card_ref->>'channelId' = p_channel AND x.card_ref->>'messageId' = p_message
      AND EXISTS (SELECT 1 FROM owner_dms d WHERE d.user_id = x.user_id AND d.surface = x.card_surface AND d.workspace_id = x.card_workspace
        AND d.external_user_id = x.card_actor AND d.channel_id = x.card_ref->>'channelId' AND d.verif = x.card_dm)
    FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  came := a.status;
  IF came = 'pending' THEN
    IF a.expires_at <= now() THEN came := 'expired';
    ELSIF p_yes IS NOT TRUE THEN came := 'declined';
    ELSE
      ok := EXISTS (SELECT 1 FROM bots b JOIN users u ON u.id = b.user_id AND u.deleting_at IS NULL WHERE b.id = a.bot_id AND b.user_id = a.user_id AND b.deleted_at IS NULL);
      FOR c IN SELECT * FROM jsonb_array_elements(a.changes->'cancel') LOOP
        PERFORM 1 FROM triggers t WHERE t.id = (c->>'id')::uuid AND t.bot_id = a.bot_id AND t.kind = c->>'kind' AND t.spec = c->'spec' FOR UPDATE;
        ok := ok AND FOUND;
      END LOOP;
      -- The count was right when the card was made, but another one may have been allowed since. No two are at once: the owner is locked.
      ok := ok AND (NOT a.changes->'add' @> '[{"kind": "event"}]' OR 5 >= (SELECT count(*) FROM triggers t WHERE t.bot_id = a.bot_id AND t.kind = 'event')
        + (SELECT count(*) FROM jsonb_array_elements(a.changes->'add') e WHERE e->>'kind' = 'event')
        - (SELECT count(DISTINCT e->>'id') FROM jsonb_array_elements(a.changes->'cancel') e WHERE e->>'kind' = 'event'));
      came := CASE WHEN ok THEN 'done' ELSE 'stale' END;
    END IF;
    IF came = 'done' THEN
      IF a.changes->'settings' @> '[{"name": "name"}]' THEN PERFORM pg_advisory_xact_lock(hashtextextended('bot_names:' || a.user_id::text, 0)); END IF;
      BEGIN
        FOR c IN SELECT * FROM jsonb_array_elements(a.changes->'settings') LOOP
          was := NULL; n := 0;
          IF c->>'app' = 'slack' THEN
            SELECT to_jsonb(s)->>(c->>'name') INTO was FROM bot_slack_apps s WHERE s.bot_id = a.bot_id AND s.user_id = a.user_id AND s.version = (c->>'gen')::int FOR UPDATE;
          ELSIF c->>'app' = 'discord' THEN
            SELECT to_jsonb(s)->>(c->>'name') INTO was FROM bot_discord_apps s WHERE s.bot_id = a.bot_id AND s.user_id = a.user_id AND s.version = (c->>'gen')::int FOR UPDATE;
          ELSIF c->>'name' IN ('personality', 'instructions', 'name', 'greeting') THEN
            SELECT CASE c->>'name' WHEN 'personality' THEN b.personality WHEN 'name' THEN b.display_name WHEN 'greeting' THEN b.greeting ELSE b.job END INTO was FROM bots b WHERE b.id = a.bot_id FOR UPDATE;
          ELSE
            SELECT CASE c->>'name' WHEN 'read_channels' THEN b.read_channels WHEN 'web_search' THEN 'web_search' = ANY (b.guest_tools) END::text INTO was FROM bots b WHERE b.id = a.bot_id FOR UPDATE;
          END IF;
          IF was IS NOT DISTINCT FROM c->>'was' THEN
            CASE concat_ws(' ', c->>'app', c->>'name')
              -- Off, it takes the other two with it. The card named those that were on, and they are off by now: one that is still on was turned on since.
              WHEN 'slack channels' THEN IF (c->>'to')::boolean OR NOT EXISTS (SELECT 1 FROM bot_slack_apps s WHERE s.bot_id = a.bot_id AND (s.guests OR s.joins)) THEN
                n := slack_app_channels(a.user_id, a.bot_id, (c->>'gen')::int, (c->>'to')::boolean); END IF;
              WHEN 'slack guests' THEN n := slack_app_guests(a.user_id, a.bot_id, (c->>'gen')::int, (c->>'to')::boolean);
              WHEN 'slack joins' THEN n := slack_app_joins(a.user_id, a.bot_id, (c->>'gen')::int, (c->>'to')::boolean);
              WHEN 'slack guests_level' THEN n := slack_app_level(a.user_id, a.bot_id, (c->>'gen')::int, 'guests', c->>'to');
              WHEN 'slack joins_level' THEN n := slack_app_level(a.user_id, a.bot_id, (c->>'gen')::int, 'joins', c->>'to');
              WHEN 'discord guests' THEN n := discord_app_guests(a.user_id, a.bot_id, (c->>'gen')::int, (c->>'to')::boolean);
              WHEN 'discord joins' THEN n := discord_app_joins(a.user_id, a.bot_id, (c->>'gen')::int, (c->>'to')::boolean);
              WHEN 'discord guests_level' THEN n := discord_app_level(a.user_id, a.bot_id, (c->>'gen')::int, 'guests', c->>'to');
              WHEN 'discord joins_level' THEN n := discord_app_level(a.user_id, a.bot_id, (c->>'gen')::int, 'joins', c->>'to');
              WHEN 'read_channels' THEN UPDATE bots SET read_channels = (c->>'to')::boolean WHERE id = a.bot_id; n := 1;
              WHEN 'web_search' THEN UPDATE bots SET guest_tools_rev = guest_tools_rev + ('web_search' = ANY (guest_tools) AND NOT (c->>'to')::boolean)::int,
                guest_tools = array_remove(guest_tools, 'web_search') || CASE WHEN (c->>'to')::boolean THEN ARRAY['web_search'] ELSE '{}' END WHERE id = a.bot_id; n := 1;
              WHEN 'personality' THEN UPDATE bots SET personality = c->>'to' WHERE id = a.bot_id; n := 1;
              WHEN 'instructions' THEN UPDATE bots SET job = c->>'to' WHERE id = a.bot_id; n := 1;
              WHEN 'greeting' THEN UPDATE bots SET greeting = c->>'to' WHERE id = a.bot_id; n := 1;
              WHEN 'name' THEN IF NOT EXISTS (SELECT 1 FROM bots o WHERE o.user_id = a.user_id AND o.id <> a.bot_id AND o.deleted_at IS NULL
                AND (c->'others' @> to_jsonb(array_remove(ARRAY[o.name, o.display_name], NULL))) IS NOT TRUE) THEN
                UPDATE bots SET display_name = c->>'to' WHERE id = a.bot_id; n := 1; END IF;
            END CASE;
            -- Its file is written by a job, which also tells the owner when it is done. It gets no text: what is saved by then is what counts.
            IF n = 1 AND c->>'name' IN ('personality', 'instructions', 'name', 'greeting') THEN
              INSERT INTO chores (user_id, kind, args, tell) SELECT a.user_id, 'edit_bot', jsonb_build_object('name', b.name, 'field', c->>'name', 'saved', b.id),
                jsonb_build_object('surface', a.card_surface, 'workspaceId', a.card_workspace, 'externalUserId', a.card_actor) FROM bots b WHERE b.id = a.bot_id;
            END IF;
          END IF;
          IF n IS DISTINCT FROM 1 THEN RAISE EXCEPTION USING ERRCODE = 'AR409', MESSAGE = 'changed since'; END IF;
        END LOOP;
      EXCEPTION WHEN SQLSTATE 'AR409' THEN came := 'stale';
      END;
    END IF;
    IF came = 'done' THEN
      IF a.changes->>'zone' IS NOT NULL THEN
        UPDATE users SET time_zone = a.changes->>'zone' WHERE id = a.user_id;
        -- What goes by the clock follows. Not where the next time has moved since: then it was just due.
        UPDATE triggers t SET next_run_at = (m->>'next')::timestamptz FROM jsonb_array_elements(a.changes->'moved') m, bots b
          WHERE t.id = (m->>'id')::uuid AND b.id = t.bot_id AND b.user_id = a.user_id AND t.enabled AND t.next_run_at = (m->>'was')::timestamptz;
      END IF;
      FOR c IN SELECT * FROM jsonb_array_elements(a.changes->'add') LOOP
        PERFORM change_wake_trigger(a.user_id, NULL, 'add', c->>'kind', a.bot_id, (c->>'next')::timestamptz, NULL, c->'spec', (c->>'created')::timestamptz);
      END LOOP;
      FOR c IN SELECT * FROM jsonb_array_elements(a.changes->'cancel') LOOP
        PERFORM change_wake_trigger(a.user_id, NULL, 'delete', c->>'kind', (c->>'id')::uuid, NULL, NULL, NULL, NULL);
      END LOOP;
    END IF;
    UPDATE asked_changes x SET status = came WHERE x.id = a.id;
  END IF;
  RETURN QUERY SELECT came, a.says, (SELECT b.name FROM bots b WHERE b.id = a.bot_id);
END
$f$;

DO $pin$ BEGIN
  EXECUTE format('ALTER FUNCTION %I.asked_changes_press(uuid, uuid, boolean, text, text, text, text, text) SET search_path = pg_catalog, %I, pg_temp', current_schema(), current_schema());
END $pin$;
