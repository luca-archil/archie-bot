-- Relay step 3a: a grant belongs to the exact claim (lease) of the run it was made for, and to one generation of the bot's
-- access to the tool. Losing the lease, or the bot losing and later getting the tool back, ends it for good.
CREATE SEQUENCE bot_connections_gen_seq;
ALTER TABLE bot_connections ADD COLUMN access_gen bigint NOT NULL DEFAULT nextval('bot_connections_gen_seq');
ALTER TABLE relay_grants ADD COLUMN claim_id uuid;
ALTER TABLE relay_grants ADD COLUMN access_gen bigint;

-- At most one approval waits at a time for a run: a bot cannot pile up questions.
CREATE UNIQUE INDEX tool_approvals_one_pending_idx ON tool_approvals (run_id) WHERE status = 'pending';

-- Making a grant takes the older one for the same run and tool away in the same transaction, so there is never none by
-- accident and never two. Null when the run is not running under this claim, or the bot may not use the tool.
CREATE FUNCTION mint_relay_grant(p_hash text, p_user uuid, p_bot uuid, p_run uuid, p_conn uuid, p_claim uuid, p_ttl_ms integer)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE made uuid;
BEGIN
  PERFORM 1 FROM runs r
    JOIN bots b ON b.id = r.bot_id AND b.user_id = r.user_id AND b.deleted_at IS NULL
    JOIN users u ON u.id = r.user_id AND u.deleting_at IS NULL
    JOIN bot_connections bc ON bc.bot_id = r.bot_id AND bc.user_id = r.user_id AND bc.connection_id = p_conn
    JOIN connections c ON c.id = bc.connection_id AND c.user_id = r.user_id AND c.provider LIKE 'mcp:%' AND c.status = 'active' AND c.taken_off_at IS NULL
    WHERE r.id = p_run AND r.user_id = p_user AND r.bot_id = p_bot AND r.status = 'running' AND r.claim_id = p_claim AND r.lease_until > now()
    FOR SHARE OF r;
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE relay_grants SET revoked_at = now() WHERE run_id = p_run AND connection_id = p_conn AND revoked_at IS NULL;
  INSERT INTO relay_grants (token_hash, user_id, bot_id, run_id, connection_id, secret_ref, url, expires_at, claim_id, access_gen)
    SELECT p_hash, r.user_id, r.bot_id, r.id, c.id, c.secret_ref, c.url,
           now() + p_ttl_ms * interval '1 millisecond', p_claim, bc.access_gen
    FROM runs r
      JOIN bot_connections bc ON bc.bot_id = r.bot_id AND bc.user_id = r.user_id AND bc.connection_id = p_conn
      JOIN connections c ON c.id = bc.connection_id AND c.user_id = r.user_id
    WHERE r.id = p_run
    RETURNING id INTO made;
  RETURN made;
END $$;

-- Asking: the caps (per person, per bot, one per run) are counted and the row written under one lock for the person, so two
-- calls at the same moment cannot both pass a count that only one of them fits in. Null when a cap is reached.
CREATE FUNCTION ask_tool_approval(p_user uuid, p_bot uuid, p_run uuid, p_conn uuid, p_grant uuid, p_tool text, p_args text,
                                  p_digest text, p_wait_ms integer, p_shown text, p_max_user integer, p_max_bot integer)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE made uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('tool_approvals:' || p_user::text, 0));
  IF (SELECT count(*) FROM tool_approvals WHERE user_id = p_user AND status = 'pending') >= p_max_user THEN RETURN NULL; END IF;
  IF (SELECT count(*) FROM tool_approvals WHERE bot_id = p_bot AND status = 'pending') >= p_max_bot THEN RETURN NULL; END IF;
  IF EXISTS (SELECT 1 FROM tool_approvals WHERE run_id = p_run AND status = 'pending') THEN RETURN NULL; END IF;
  INSERT INTO tool_approvals (user_id, bot_id, run_id, connection_id, grant_id, tool, args_json, digest, expires_at, shown)
    VALUES (p_user, p_bot, p_run, p_conn, p_grant, p_tool, p_args, p_digest, now() + p_wait_ms * interval '1 millisecond', p_shown::jsonb)
    RETURNING id INTO made;
  RETURN made;
END $$;
