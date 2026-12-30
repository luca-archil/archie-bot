-- The run that "Try it now" on this card started last.
ALTER TABLE asked_changes ADD COLUMN practice_run uuid;

-- That press. It counts where, and for whom, Allow does (asked_changes_press). While the card can still be answered it queues one run of the schedule on
-- it, with the prompt that is on record, unless the last one isn't through yet, and says 'practice'. Its answer goes under the card and nowhere else: to the
-- owner's direct message with archie, also when the schedule is for a channel. A card that is over says how it ended, as with a late Allow. No row for anybody else.
CREATE FUNCTION asked_changes_practice(p_user uuid, p_id uuid, p_surface text, p_workspace text, p_actor text, p_channel text, p_message text)
RETURNS TABLE (status text, says text, bot text) LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE a asked_changes; v_name text; v_thread text; v_run uuid;
BEGIN
  -- As every other start of a run: the owner first, then what is theirs. An account that is going starts nothing.
  PERFORM 1 FROM users u WHERE u.id = p_user AND u.deleting_at IS NULL FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT * INTO a FROM asked_changes x WHERE x.id = p_id AND x.user_id = p_user
      AND x.card_surface = p_surface AND x.card_workspace = p_workspace AND x.card_actor = p_actor AND x.card_ref->>'channelId' = p_channel AND x.card_ref->>'messageId' = p_message
      AND EXISTS (SELECT 1 FROM owner_dms d WHERE d.user_id = x.user_id AND d.surface = x.card_surface AND d.workspace_id = x.card_workspace
        AND d.external_user_id = x.card_actor AND d.channel_id = x.card_ref->>'channelId' AND d.verif = x.card_dm)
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
      AND NOT jsonb_path_exists(a.changes, '$.add[*].spec ? (@.say == true)') AND jsonb_path_exists(a.changes, '$.add[*].spec.prompt ? (@ != "")'))) THEN RETURN; END IF;
  IF NOT EXISTS (SELECT 1 FROM runs r WHERE r.id = a.practice_run AND r.status IN ('queued', 'running')) THEN
    -- The conversation it is in: on archie's page that is the bot's, in Discord the direct message itself, in Slack the thread under the card.
    v_thread := CASE p_surface WHEN 'web' THEN a.bot_id::text WHEN 'discord' THEN p_channel ELSE p_message END;
    INSERT INTO runs (user_id, bot_id, trigger_kind, event, reply_to) VALUES (a.user_id, a.bot_id, 'schedule',
      jsonb_build_object('kind', 'schedule', 'text', a.changes->'add'->0->'spec'->>'prompt', 'practice', true),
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
  EXECUTE format('ALTER FUNCTION %I.asked_changes_practice(uuid, uuid, text, text, text, text, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.asked_changes_practice(uuid, uuid, text, text, text, text, text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.asked_changes_practice(uuid, uuid, text, text, text, text, text) TO %I', s, 'archie_gateway');
END
$grants$;
