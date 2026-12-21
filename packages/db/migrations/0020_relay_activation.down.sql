DROP FUNCTION run_waited_ms(uuid);
DROP TRIGGER tool_approvals_wait ON tool_approvals;
DROP FUNCTION tool_approvals_wait_marks();
ALTER TABLE tool_approvals DROP COLUMN wait_ended_at;
ALTER TABLE tool_approvals DROP COLUMN card_sent_at;
DROP TRIGGER connections_gen ON connections;
DROP FUNCTION connections_bump_gen();
ALTER TABLE relay_grants DROP COLUMN conn_gen;
ALTER TABLE connections DROP COLUMN conn_gen;
DROP SEQUENCE connections_gen_seq;
CREATE OR REPLACE FUNCTION mint_relay_grant(p_hash text, p_user uuid, p_bot uuid, p_run uuid, p_conn uuid, p_claim uuid, p_ttl_ms integer)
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
