-- Relay activation fixes (Red Team, PR 118).
-- 1. A connection has a generation that changes whenever what a grant was made for changes (its credentials, mode, address, or
--    whether it is active or switched off). A grant keeps the generation it was made with, so going back to the same settings
--    later (open, then keyed, then open again) does not bring an old grant back: the generation only ever moves forward.
CREATE SEQUENCE connections_gen_seq;
ALTER TABLE connections ADD COLUMN conn_gen bigint NOT NULL DEFAULT nextval('connections_gen_seq');
ALTER TABLE relay_grants ADD COLUMN conn_gen bigint;
CREATE FUNCTION connections_bump_gen() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.secret_ref IS DISTINCT FROM OLD.secret_ref OR NEW.auth IS DISTINCT FROM OLD.auth OR NEW.url IS DISTINCT FROM OLD.url
     OR NEW.status IS DISTINCT FROM OLD.status OR NEW.taken_off_at IS DISTINCT FROM OLD.taken_off_at THEN
    NEW.conn_gen := nextval('connections_gen_seq');
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER connections_gen BEFORE UPDATE ON connections FOR EACH ROW EXECUTE FUNCTION connections_bump_gen();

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
    FOR SHARE OF r, c;
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE relay_grants SET revoked_at = now() WHERE run_id = p_run AND connection_id = p_conn AND revoked_at IS NULL;
  INSERT INTO relay_grants (token_hash, user_id, bot_id, run_id, connection_id, secret_ref, url, expires_at, claim_id, access_gen, conn_gen)
    SELECT p_hash, r.user_id, r.bot_id, r.id, c.id, c.secret_ref, c.url,
           now() + p_ttl_ms * interval '1 millisecond', p_claim, bc.access_gen, c.conn_gen
    FROM runs r
      JOIN bot_connections bc ON bc.bot_id = r.bot_id AND bc.user_id = r.user_id AND bc.connection_id = p_conn
      JOIN connections c ON c.id = bc.connection_id AND c.user_id = r.user_id
    WHERE r.id = p_run
    RETURNING id INTO made;
  RETURN made;
END $$;

-- 4. Time spent waiting for a person counts from the moment the card was received (its message is on record) to the moment the
--    approval left "pending" for any reason (answered, declined, expired, cancelled), never past its deadline. A card that never
--    went out, or a cancelled one, stops counting at once. One function, so the worker and the relay count the same way, and only
--    approvals made under the run's current claim count.
ALTER TABLE tool_approvals ADD COLUMN card_sent_at timestamptz;
ALTER TABLE tool_approvals ADD COLUMN wait_ended_at timestamptz;
CREATE FUNCTION tool_approvals_wait_marks() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.card_ref IS NULL AND NEW.card_ref IS NOT NULL AND NEW.card_sent_at IS NULL THEN NEW.card_sent_at := now(); END IF;
  IF OLD.status = 'pending' AND NEW.status <> 'pending' AND NEW.wait_ended_at IS NULL THEN NEW.wait_ended_at := now(); END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER tool_approvals_wait BEFORE UPDATE ON tool_approvals FOR EACH ROW EXECUTE FUNCTION tool_approvals_wait_marks();
CREATE FUNCTION run_waited_ms(p_run uuid) RETURNS double precision LANGUAGE sql STABLE AS $$
  SELECT COALESCE(SUM(GREATEST(0, EXTRACT(EPOCH FROM (LEAST(COALESCE(a.wait_ended_at, now()), a.expires_at) - a.card_sent_at)) * 1000)), 0)::float8
  FROM tool_approvals a
    JOIN relay_grants g ON g.id = a.grant_id
    JOIN runs r ON r.id = a.run_id AND r.user_id = a.user_id AND r.claim_id = g.claim_id
  WHERE a.run_id = p_run AND a.card_sent_at IS NOT NULL
$$;
