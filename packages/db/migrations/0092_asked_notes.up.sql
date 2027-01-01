-- The note in the channel an owner asked in, for a change that waits for their Allow (asked_changes). One for each, tried once.
CREATE TABLE asked_notes (
  asked_id   uuid PRIMARY KEY, -- no reference: a change goes with its bot or its run, and the note still has to be changed then
  user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  place      jsonb NOT NULL, -- where they asked (runs.reply_to)
  key        uuid NOT NULL DEFAULT gen_random_uuid(), -- on the buttons of the private card alone: who has it was shown what it is about
  ref        jsonb, -- the note, once it is out. In Slack there is none: the card itself is shown to them alone at once
  closed_at  timestamptz
);
CREATE INDEX asked_notes_user_idx ON asked_notes (user_id);
CREATE INDEX asked_notes_open_idx ON asked_notes (created_at) WHERE ref IS NOT NULL AND closed_at IS NULL;

DO $rights$
BEGIN
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I.asked_notes TO archie_worker', current_schema());
END
$rights$;

-- What the private card says, for the one who asked and nobody else (no row). key: only while it can still be answered.
CREATE FUNCTION asked_note_open(p_user uuid, p_id uuid, p_surface text, p_workspace text, p_actor text, p_via text, p_gen integer)
RETURNS TABLE (status text, says text, bot text, places jsonb, key uuid) LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT CASE WHEN a.status = 'pending' AND a.expires_at <= now() THEN 'expired' ELSE a.status END, a.says, (SELECT b.name FROM bots b WHERE b.id = a.bot_id),
      jsonb_path_query_array(a.changes, '$.add[*].spec.to') || jsonb_path_query_array(a.changes, '$.cancel[*].spec.to'), CASE WHEN a.status = 'pending' AND a.expires_at > now() THEN n.key END
    FROM asked_notes n JOIN asked_changes a ON a.id = n.asked_id AND a.user_id = n.user_id WHERE n.asked_id = p_id AND n.user_id = p_user AND n.place->>'surface' = p_surface AND coalesce(n.place->>'workspaceId', '') = p_workspace AND n.place->>'externalUserId' = p_actor
      AND EXISTS (SELECT 1 FROM identities i JOIN users u ON u.id = i.user_id AND u.deleting_at IS NULL WHERE i.user_id = n.user_id AND i.surface = p_surface AND i.workspace_id = p_workspace AND i.external_user_id = p_actor) AND (p_via IS NULL OR n.place->>'gen' = p_gen::text) AND NOT quiet_there(n.place) AND (n.place->>'via' IS NULL AND p_via IS NULL OR n.place->>'via' = p_via AND EXISTS (SELECT 1 FROM bot_discord_apps d WHERE d.bot_id = a.bot_id AND d.user_id = a.user_id
        AND p_via = 'discord:' || d.app_id AND d.version = p_gen AND d.status = 'ok')) AND NOT (jsonb_path_exists(a.changes, '$.add[*].spec ? (@.what == "mail")') OR jsonb_path_exists(a.changes, '$.cancel[*].spec ? (@.what == "mail")'));
$f$;

-- The answer on that private card. p_key: only its own buttons have it. It counts as a press on a card in a direct message that is still its owner's, the one that counts if it can be:
-- asked_changes_press does all the rest, once. No row for anybody else.
CREATE FUNCTION asked_note_press(p_user uuid, p_id uuid, p_yes boolean, p_surface text, p_workspace text, p_actor text, p_key text, p_via text, p_gen integer)
RETURNS TABLE (status text, says text, bot text) LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE card record;
BEGIN
  -- In the order a removal from the list and disconnecting take them (people.js): the list, the owner, the account pressed with, the request; the app after its owner. So each of those
  -- comes before this press or after all of it, and what is looked at below is as of then.
  PERFORM pg_advisory_xact_lock_shared('people_policy'::regclass::oid::bigint);
  IF EXISTS (SELECT 1 FROM people_policy) AND people_may(p_surface || ':' || p_actor, false) IS NOT TRUE THEN RETURN; END IF;
  PERFORM 1 FROM users u WHERE u.id = p_user AND u.deleting_at IS NULL FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  IF p_via LIKE 'slack:%' THEN
    PERFORM 1 FROM bot_slack_apps d WHERE d.user_id = p_user AND p_via = 'slack:' || d.app_id AND d.version = p_gen AND d.status = 'ok' AND d.channels FOR UPDATE;
    IF NOT FOUND THEN RETURN; END IF;
  ELSIF p_via IS NOT NULL THEN
    PERFORM 1 FROM bot_discord_apps d WHERE d.user_id = p_user AND p_via = 'discord:' || d.app_id AND d.version = p_gen AND d.status = 'ok' FOR SHARE;
    IF NOT FOUND THEN RETURN; END IF;
  END IF;
  PERFORM 1 FROM identities i WHERE i.user_id = p_user AND i.surface = p_surface AND i.workspace_id = p_workspace AND i.external_user_id = p_actor FOR KEY SHARE;
  IF NOT FOUND THEN RETURN; END IF;
  -- The bot it was asked through, as the page takes it to make it silent in a channel: that comes before all of this or after it.
  PERFORM 1 FROM bots b WHERE b.user_id = p_user AND b.id = (SELECT (n.place->>'botId')::uuid FROM asked_notes n WHERE n.asked_id = p_id AND n.user_id = p_user) FOR NO KEY UPDATE;
  -- After its owner, as asked_changes_press takes them: nobody else answers, and no cards change places, until this is done.
  PERFORM 1 FROM asked_changes a WHERE a.id = p_id AND a.user_id = p_user FOR UPDATE;
  SELECT c.* INTO card FROM asked_notes n JOIN asked_changes a ON a.id = n.asked_id AND a.user_id = n.user_id CROSS JOIN LATERAL (
      SELECT 1 AS place, a.card_surface AS surface, a.card_workspace AS workspace, a.card_actor AS actor, a.card_dm AS dm, a.card_ref AS ref
      UNION ALL SELECT 2, o.surface, o.workspace_id, o.actor, o.dm, o.ref FROM asked_cards o WHERE o.asked_id = a.id) c
    JOIN owner_dms d ON d.user_id = a.user_id AND d.surface = c.surface AND d.workspace_id = c.workspace AND d.external_user_id = c.actor AND d.channel_id = c.ref->>'channelId' AND d.verif = c.dm
    WHERE n.asked_id = p_id AND n.user_id = p_user AND n.place->>'surface' = p_surface AND coalesce(n.place->>'workspaceId', '') = p_workspace AND n.place->>'externalUserId' = p_actor
      AND EXISTS (SELECT 1 FROM identities i JOIN users u ON u.id = i.user_id AND u.deleting_at IS NULL WHERE i.user_id = n.user_id AND i.surface = p_surface AND i.workspace_id = p_workspace AND i.external_user_id = p_actor) AND (p_via IS NULL OR n.place->>'gen' = p_gen::text) AND NOT quiet_there(n.place) AND n.key::text = p_key AND ((n.place->>'via' IS NULL AND p_via IS NULL OR n.place->>'via' = p_via AND EXISTS (SELECT 1 FROM bot_discord_apps d WHERE d.bot_id = a.bot_id AND d.user_id = a.user_id
        AND p_via = 'discord:' || d.app_id AND d.version = p_gen AND d.status = 'ok')) OR (n.place->>'via' = p_via AND EXISTS (SELECT 1 FROM bot_slack_apps d WHERE d.bot_id = a.bot_id AND d.user_id = a.user_id AND p_surface = 'slack'
        AND p_via = 'slack:' || d.app_id AND d.team_id = p_workspace AND d.version = p_gen AND d.status = 'ok' AND d.channels))) AND NOT (jsonb_path_exists(a.changes, '$.add[*].spec ? (@.what == "mail")') OR jsonb_path_exists(a.changes, '$.cancel[*].spec ? (@.what == "mail")')) ORDER BY c.place LIMIT 1;
  IF NOT FOUND THEN RETURN; END IF;
  -- Its buttons reach us, then: the next cards needn't say what to do when they don't.
  UPDATE bot_slack_apps d SET buttons_app = d.app_id WHERE d.user_id = p_user AND p_via = 'slack:' || d.app_id AND d.buttons_app IS DISTINCT FROM d.app_id;
  RETURN QUERY SELECT p.status, p.says, p.bot FROM asked_changes_press(p_user, p_id, p_yes, card.surface, card.workspace, card.actor, card.ref->>'channelId', card.ref->>'messageId') p;
END
$f$;
DO $grants$
DECLARE
  s text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.asked_note_open(uuid, uuid, text, text, text, text, integer) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.asked_note_open(uuid, uuid, text, text, text, text, integer) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.asked_note_open(uuid, uuid, text, text, text, text, integer) TO %I', s, 'archie_gateway');
  EXECUTE format('ALTER FUNCTION %I.asked_note_press(uuid, uuid, boolean, text, text, text, text, text, integer) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.asked_note_press(uuid, uuid, boolean, text, text, text, text, text, integer) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.asked_note_press(uuid, uuid, boolean, text, text, text, text, text, integer) TO %I', s, 'archie_gateway');
END
$grants$;
