-- The note in the channel somebody asked in, for a request of theirs that waits (tool_approvals). One for each, tried once.
CREATE TABLE tool_notes (
  approval_id uuid PRIMARY KEY, -- no reference: a request goes with its tool or its bot, and the note still has to be changed then
  user_id     uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  place       jsonb NOT NULL, -- where they asked (runs.reply_to)
  key         uuid NOT NULL DEFAULT gen_random_uuid(), -- on the buttons of the private card alone: who has it was shown what it is about
  ref         jsonb, -- the note, once it is out
  closed_at   timestamptz
);
CREATE INDEX tool_notes_user_idx ON tool_notes (user_id);
CREATE INDEX tool_notes_open_idx ON tool_notes (created_at) WHERE ref IS NOT NULL AND closed_at IS NULL;

DO $rights$
BEGIN
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I.tool_notes TO archie_worker', current_schema());
END
$rights$;

-- What the private card says, for the one who asked and nobody else (no row). Once it is over: only what it came to.
CREATE FUNCTION tool_note_open(p_user uuid, p_approval uuid, p_surface text, p_workspace text, p_actor text)
RETURNS TABLE (status text, outcome text, tool text, args_json text, shown jsonb, bot text, left_ms double precision, key uuid) LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT CASE WHEN a.status IN ('pending', 'approved') AND a.expires_at <= now() THEN 'expired' ELSE a.status END, a.outcome,
      CASE WHEN w.waits THEN a.tool END, CASE WHEN w.waits THEN a.args_json END, CASE WHEN w.waits THEN a.shown END,
      CASE WHEN w.waits THEN (SELECT b.name FROM bots b WHERE b.id = a.bot_id) END,
      CASE WHEN w.waits THEN (EXTRACT(EPOCH FROM a.expires_at - now()) * 1000)::float8 END, CASE WHEN w.waits THEN n.key END
    FROM tool_notes n JOIN tool_approvals a ON a.id = n.approval_id AND a.user_id = n.user_id CROSS JOIN LATERAL (SELECT a.status = 'pending' AND a.expires_at > now() AS waits) w
    WHERE n.approval_id = p_approval AND n.user_id = p_user AND n.place->>'surface' = p_surface AND coalesce(n.place->>'workspaceId', '') = p_workspace AND n.place->>'externalUserId' = p_actor
      AND EXISTS (SELECT 1 FROM identities i JOIN users u ON u.id = i.user_id AND u.deleting_at IS NULL WHERE i.user_id = n.user_id AND i.surface = p_surface AND i.workspace_id = p_workspace AND i.external_user_id = p_actor);
$f$;

-- The answer on that private card. p_key: only its own buttons have it. The card in the direct message stays the one that counts, and has to be in a direct message that
-- is still its owner's: everything after this (consume, dispatch) goes by that one. made: this press decided; otherwise what the request came to. No row for anybody else.
CREATE FUNCTION tool_note_press(p_user uuid, p_approval uuid, p_yes boolean, p_surface text, p_workspace text, p_actor text, p_key text)
RETURNS TABLE (status text, outcome text, made boolean) LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
  -- In the order disconnecting takes them (people.js): the owner, the account pressed with, the request. So one of the two comes first, and what is looked at below is as of then.
  PERFORM 1 FROM users u WHERE u.id = p_user AND u.deleting_at IS NULL FOR SHARE;
  IF NOT FOUND THEN RETURN; END IF;
  PERFORM 1 FROM identities i WHERE i.user_id = p_user AND i.surface = p_surface AND i.workspace_id = p_workspace AND i.external_user_id = p_actor FOR KEY SHARE;
  IF NOT FOUND THEN RETURN; END IF;
  IF NOT EXISTS (SELECT 1 FROM tool_notes n WHERE n.approval_id = p_approval AND n.user_id = p_user AND n.place->>'surface' = p_surface AND coalesce(n.place->>'workspaceId', '') = p_workspace AND n.place->>'externalUserId' = p_actor
      AND EXISTS (SELECT 1 FROM identities i JOIN users u ON u.id = i.user_id AND u.deleting_at IS NULL WHERE i.user_id = n.user_id AND i.surface = p_surface AND i.workspace_id = p_workspace AND i.external_user_id = p_actor) AND n.key::text = p_key) THEN RETURN; END IF;
  PERFORM 1 FROM tool_approvals a WHERE a.id = p_approval AND a.user_id = p_user FOR UPDATE;
  RETURN QUERY UPDATE tool_approvals a SET status = CASE WHEN p_yes THEN 'approved' ELSE 'declined' END, decided_at = now()
    WHERE a.id = p_approval AND a.user_id = p_user AND a.status = 'pending' AND a.expires_at > clock_timestamp()
      AND EXISTS (SELECT 1 FROM owner_dms d WHERE d.user_id = a.user_id AND d.surface = a.card_surface AND d.workspace_id = a.card_workspace
        AND d.external_user_id = a.card_actor AND d.channel_id = a.card_ref->>'channelId' AND d.verif = a.card_dm)
    RETURNING a.status, NULL::text, true;
  IF FOUND THEN RETURN; END IF;
  RETURN QUERY SELECT CASE WHEN a.status = 'approved' AND a.expires_at < now() THEN 'expired' ELSE a.status END, a.outcome, false FROM tool_approvals a WHERE a.id = p_approval AND a.user_id = p_user;
END
$f$;
DO $grants$
DECLARE
  s text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.tool_note_open(uuid, uuid, text, text, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.tool_note_open(uuid, uuid, text, text, text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.tool_note_open(uuid, uuid, text, text, text) TO %I', s, 'archie_gateway');
  EXECUTE format('ALTER FUNCTION %I.tool_note_press(uuid, uuid, boolean, text, text, text, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.tool_note_press(uuid, uuid, boolean, text, text, text, text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.tool_note_press(uuid, uuid, boolean, text, text, text, text) TO %I', s, 'archie_gateway');
END
$grants$;
