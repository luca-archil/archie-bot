-- The other cards for a change that waits for its owner (asked_changes), one for each direct message of theirs. ref: null until it is out.
CREATE TABLE asked_cards (
  asked_id     uuid NOT NULL, -- no reference: a change goes with its bot or its run, and the card can still be there then
  user_id      uuid REFERENCES users (id) ON DELETE SET NULL, -- an account that is deleted: its cards still have to come off, and only this row says where they are
  created_at   timestamptz NOT NULL DEFAULT now(),
  surface      text NOT NULL,
  workspace_id text NOT NULL,
  actor        text NOT NULL,
  dm           uuid NOT NULL, -- the exact DM verification it goes through (owner_dms)
  ref          jsonb,
  tries        integer NOT NULL DEFAULT 1, -- 0: so far only the first card was tried here, the one that counts
  after        timestamptz NOT NULL,
  closed_at    timestamptz,
  close_after  timestamptz NOT NULL DEFAULT now(), -- taking a card off that failed is tried again then
  -- Where what was asked may still show, as in tool_cards: each try with its place, also of the first card (first), and the card itself (ref) once that is known. One goes only when it is sure that nothing shows there.
  showing      jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(showing) = 'array'),
  PRIMARY KEY (asked_id, surface, workspace_id)
);
CREATE INDEX asked_cards_user_idx ON asked_cards (user_id);

DO $rights$
BEGIN
  EXECUTE format('GRANT SELECT ON %I.asked_cards TO archie_web', current_schema());
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I.asked_cards TO archie_worker', current_schema());
END
$rights$;

-- Makes the card somebody answers on the one that counts, while the change waits and that card is in a direct message that is still its owner's. The two change places, so
-- none is lost. Nothing for any other card. Whoever calls this has the owner locked already, and the change stays locked until they are done.
CREATE FUNCTION asked_card_here(p_user uuid, p_id uuid, p_surface text, p_workspace text, p_actor text, p_channel text, p_message text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE was asked_changes; here asked_cards; tried jsonb;
BEGIN
  SELECT a.* INTO was FROM asked_changes a WHERE a.id = p_id AND a.user_id = p_user AND a.status = 'pending' AND a.card_ref IS NOT NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT c.* INTO here FROM asked_cards c
    JOIN owner_dms d ON d.user_id = p_user AND d.surface = c.surface AND d.workspace_id = c.workspace_id AND d.external_user_id = c.actor AND d.channel_id = c.ref->>'channelId' AND d.verif = c.dm
    WHERE c.asked_id = p_id AND c.surface = p_surface AND c.workspace_id = p_workspace AND c.actor = p_actor AND c.ref->>'channelId' = p_channel AND c.ref->>'messageId' = p_message
    FOR UPDATE OF c;
  IF NOT FOUND THEN RETURN; END IF;
  -- What the tries of the first card left at the place the other one goes to.
  DELETE FROM asked_cards c WHERE c.asked_id = p_id AND c.surface = was.card_surface AND c.workspace_id = was.card_workspace AND (c.surface, c.workspace_id) <> (here.surface, here.workspace_id)
    RETURNING c.showing INTO tried;
  here.showing := here.showing || coalesce(tried, '[]');
  UPDATE asked_cards c SET surface = was.card_surface, workspace_id = was.card_workspace, actor = was.card_actor, dm = was.card_dm, ref = was.card_ref,
      showing = here.showing || CASE WHEN here.showing @> jsonb_build_array(jsonb_build_object('surface', was.card_surface, 'workspaceId', was.card_workspace, 'messageId', was.card_ref->>'messageId')) THEN '[]'
        ELSE jsonb_build_array(jsonb_build_object('surface', was.card_surface, 'workspaceId', was.card_workspace, 'actor', was.card_actor, 'channelId', was.card_ref->>'channelId',
          'messageId', was.card_ref->>'messageId', 'ref', was.card_ref)) END
    WHERE c.asked_id = here.asked_id AND c.surface = here.surface AND c.workspace_id = here.workspace_id;
  UPDATE asked_changes a SET card_surface = here.surface, card_workspace = here.workspace_id, card_actor = here.actor, card_dm = here.dm, card_ref = here.ref WHERE a.id = was.id;
END
$f$;

-- Allow and Decline, and Try it now, on any of the cards. Nothing else about them changes.
CREATE OR REPLACE FUNCTION asked_changes_press(p_user uuid, p_id uuid, p_yes boolean, p_surface text, p_workspace text, p_actor text, p_channel text, p_message text)
RETURNS TABLE (status text, says text, bot text) LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE a record; c jsonb; came text; ok boolean; was text; n int;
BEGIN
  -- The owner first and then the card, as Try it now does and as an account's deletion takes them: the other way round two could wait for each other.
  PERFORM 1 FROM users u WHERE u.id = p_user FOR NO KEY UPDATE;
  PERFORM asked_card_here(p_user, p_id, p_surface, p_workspace, p_actor, p_channel, p_message);
  SELECT * INTO a FROM asked_changes x WHERE x.id = p_id AND x.user_id = p_user
      AND (x.card_surface = p_surface AND x.card_workspace = p_workspace AND x.card_actor = p_actor AND x.card_ref->>'channelId' = p_channel AND x.card_ref->>'messageId' = p_message
        AND EXISTS (SELECT 1 FROM owner_dms d WHERE d.user_id = x.user_id AND d.surface = x.card_surface AND d.workspace_id = x.card_workspace
          AND d.external_user_id = x.card_actor AND d.channel_id = x.card_ref->>'channelId' AND d.verif = x.card_dm)
      OR x.status <> 'pending' AND EXISTS (SELECT 1 FROM asked_cards c JOIN owner_dms d ON d.user_id = x.user_id AND d.surface = c.surface AND d.workspace_id = c.workspace_id
          AND d.external_user_id = c.actor AND d.channel_id = c.ref->>'channelId' AND d.verif = c.dm
        WHERE c.asked_id = x.id AND c.surface = p_surface AND c.workspace_id = p_workspace AND c.actor = p_actor AND c.ref->>'channelId' = p_channel AND c.ref->>'messageId' = p_message))
    FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  came := a.status;
  IF came = 'pending' THEN
    IF a.expires_at <= clock_timestamp() THEN came := 'expired'; -- the time it is now: now() is when the press began, and it may have waited for the locks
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
      ok := ok AND (NOT a.changes->'add' @> '[{"kind": "rule"}]' OR 10 >= (SELECT count(*) FROM triggers t WHERE t.bot_id = a.bot_id AND t.kind = 'rule')
        + (SELECT count(*) FROM jsonb_array_elements(a.changes->'add') e WHERE e->>'kind' = 'rule')
        - (SELECT count(DISTINCT e->>'id') FROM jsonb_array_elements(a.changes->'cancel') e WHERE e->>'kind' = 'rule'));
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

CREATE OR REPLACE FUNCTION asked_changes_practice(p_user uuid, p_id uuid, p_surface text, p_workspace text, p_actor text, p_channel text, p_message text)
RETURNS TABLE (status text, says text, bot text) LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE a asked_changes; v_name text; v_thread text; v_run uuid;
BEGIN
  -- As every other start of a run: the owner first, then what is theirs. An account that is going starts nothing.
  PERFORM 1 FROM users u WHERE u.id = p_user AND u.deleting_at IS NULL FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  PERFORM asked_card_here(p_user, p_id, p_surface, p_workspace, p_actor, p_channel, p_message);
  SELECT * INTO a FROM asked_changes x WHERE x.id = p_id AND x.user_id = p_user
      AND (x.card_surface = p_surface AND x.card_workspace = p_workspace AND x.card_actor = p_actor AND x.card_ref->>'channelId' = p_channel AND x.card_ref->>'messageId' = p_message
        AND EXISTS (SELECT 1 FROM owner_dms d WHERE d.user_id = x.user_id AND d.surface = x.card_surface AND d.workspace_id = x.card_workspace
          AND d.external_user_id = x.card_actor AND d.channel_id = x.card_ref->>'channelId' AND d.verif = x.card_dm)
      OR x.status <> 'pending' AND EXISTS (SELECT 1 FROM asked_cards c JOIN owner_dms d ON d.user_id = x.user_id AND d.surface = c.surface AND d.workspace_id = c.workspace_id
          AND d.external_user_id = c.actor AND d.channel_id = c.ref->>'channelId' AND d.verif = c.dm
        WHERE c.asked_id = x.id AND c.surface = p_surface AND c.workspace_id = p_workspace AND c.actor = p_actor AND c.ref->>'channelId' = p_channel AND c.ref->>'messageId' = p_message))
    FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT b.name INTO v_name FROM bots b WHERE b.id = a.bot_id AND b.deleted_at IS NULL AND b.ready_at IS NOT NULL;
  IF a.status = 'pending' AND a.expires_at <= clock_timestamp() THEN a.status := 'expired'; END IF;
  IF a.status = 'pending' AND v_name IS NULL THEN a.status := 'stale'; END IF;
  IF a.status <> 'pending' THEN
    UPDATE asked_changes x SET status = a.status WHERE x.id = a.id AND x.status = 'pending';
    RETURN QUERY SELECT a.status, a.says, v_name; RETURN;
  END IF;
  IF NOT ((jsonb_path_query_array(a.changes, '$.add[*]') @> '[{"kind": "schedule"}]' AND jsonb_array_length(jsonb_path_query_array(a.changes, '$.add[*]')) = 1
      AND NOT jsonb_path_exists(a.changes, '$.cancel[*]') AND NOT jsonb_path_exists(a.changes, '$.settings[*]')
      AND NOT jsonb_path_exists(a.changes, '$.add[*].spec ? (@.say == true)') AND jsonb_path_exists(a.changes, '$.add[*].spec.prompt ? (@ != "")'))) THEN RETURN; END IF;
  IF NOT EXISTS (SELECT 1 FROM runs r WHERE r.id = a.practice_run AND r.status IN ('queued', 'running')) THEN
    -- The conversation it is in: on archie's page that is the bot's, in Discord the direct message itself, in Slack the thread under the card.
    v_thread := CASE p_surface WHEN 'web' THEN a.bot_id::text WHEN 'discord' THEN p_channel ELSE p_message END;
    -- Not the event of a schedule: a worker from before this knows no 'practice' and has it fail, instead of doing the job for real.
    INSERT INTO runs (user_id, bot_id, trigger_kind, event, reply_to) VALUES (a.user_id, a.bot_id, 'schedule',
      jsonb_build_object('kind', 'practice', 'prompt', a.changes->'add'->0->'spec'->>'prompt'),
      jsonb_build_object('surface', p_surface, 'workspaceId', p_workspace, 'channelId', p_channel, 'threadId', v_thread, 'externalUserId', p_actor, 'private', true)) RETURNING id INTO v_run;
    UPDATE asked_changes x SET practice_run = v_run WHERE x.id = a.id;
    -- What the owner writes under it is for this bot.
    INSERT INTO threads (surface, workspace_id, channel_id, thread_id, user_id, bot_id) VALUES (p_surface, p_workspace, p_channel, v_thread, a.user_id, a.bot_id) ON CONFLICT DO NOTHING;
  END IF;
  RETURN QUERY SELECT 'practice'::text, NULL::text, v_name;
END
$f$;

DO $grants$
DECLARE
  s text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.asked_card_here(uuid, uuid, text, text, text, text, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.asked_card_here(uuid, uuid, text, text, text, text, text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.asked_changes_practice(uuid, uuid, text, text, text, text, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.asked_changes_practice(uuid, uuid, text, text, text, text, text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.asked_changes_practice(uuid, uuid, text, text, text, text, text) TO %I', s, 'archie_gateway');
END
$grants$;
