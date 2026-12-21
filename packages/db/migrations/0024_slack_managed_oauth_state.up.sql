-- Slack managed apps, step B: the one-use state for an install callback. Only a hash of the state is kept; consuming it is one
-- DELETE ... RETURNING, so two callers at once get one success and one "no such state". Same ownership and grant rules as 0022.
CREATE TABLE slack_managed_oauth_states (
  state_hash text PRIMARY KEY CHECK (state_hash ~ '^[0-9a-f]{64}$'),
  child_id   uuid NOT NULL REFERENCES slack_managed_children (id),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- admin: shows an install link for a child that is waiting for one.
CREATE FUNCTION slack_managed_issue_state(p_child uuid, p_hash text, p_ttl_seconds integer)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE c slack_managed_children%ROWTYPE;
BEGIN
  SELECT * INTO c FROM slack_managed_children WHERE id = p_child FOR UPDATE;
  IF NOT FOUND OR c.fenced_at IS NOT NULL OR c.state NOT IN ('awaiting_install_approval', 'verifying_install', 'disabled') THEN
    RAISE EXCEPTION 'slack managed: that child is not waiting for an install' USING ERRCODE = '42501';
  END IF;
  DELETE FROM slack_managed_oauth_states WHERE child_id = p_child OR expires_at <= now();
  INSERT INTO slack_managed_oauth_states (state_hash, child_id, expires_at)
    VALUES (p_hash, p_child, now() + make_interval(secs => least(greatest(p_ttl_seconds, 60), 3600)));
END
$f$;

-- manager: spends a state. 'replayed_code' when there is none (never issued, or already spent), 'expired_state' when it ran out.
CREATE FUNCTION slack_managed_consume_state(p_hash text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE v_child uuid; v_expires timestamptz;
BEGIN
  DELETE FROM slack_managed_oauth_states WHERE state_hash = p_hash RETURNING child_id, expires_at INTO v_child, v_expires;
  IF v_child IS NULL THEN RAISE EXCEPTION 'replayed_code' USING ERRCODE = '42501'; END IF;
  IF v_expires <= now() THEN RAISE EXCEPTION 'expired_state' USING ERRCODE = '42501'; END IF;
  RETURN v_child;
END
$f$;

DO $path$
DECLARE f text;
BEGIN
  FOR f IN SELECT p.oid::regprocedure::text FROM pg_proc p WHERE p.pronamespace = current_schema()::regnamespace AND p.proname IN ('slack_managed_issue_state', 'slack_managed_consume_state') LOOP
    EXECUTE format('ALTER FUNCTION %s SET search_path TO %I, pg_temp', f, current_schema());
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;
END
$path$;
REVOKE ALL ON slack_managed_oauth_states FROM PUBLIC;

-- Hand over and grant, only when the set-up of 0022 worked; otherwise the feature is off and this stays unreachable.
DO $grant$
DECLARE t text; lent boolean := false;
BEGIN
  IF NOT (SELECT ready FROM slack_managed_meta) THEN RETURN; END IF;
  BEGIN
    IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
      EXECUTE format('GRANT slack_managed_owner TO %I', current_user);
      lent := true;
    END IF;
    EXECUTE format('GRANT CREATE ON SCHEMA %I TO slack_managed_owner', current_schema());
    GRANT EXECUTE ON FUNCTION slack_managed_issue_state(uuid, text, integer) TO slack_managed_admin;
    GRANT EXECUTE ON FUNCTION slack_managed_consume_state(text) TO slack_managed_manager;
    ALTER TABLE slack_managed_oauth_states OWNER TO slack_managed_owner;
    ALTER FUNCTION slack_managed_issue_state(uuid, text, integer) OWNER TO slack_managed_owner;
    ALTER FUNCTION slack_managed_consume_state(text) OWNER TO slack_managed_owner;
    EXECUTE format('REVOKE CREATE ON SCHEMA %I FROM slack_managed_owner', current_schema());
    IF lent THEN EXECUTE format('REVOKE slack_managed_owner FROM %I', current_user); END IF;
  EXCEPTION WHEN insufficient_privilege THEN
    UPDATE slack_managed_meta SET ready = false, detail = SQLERRM;
    RAISE WARNING 'slack managed apps: not set up (%), the feature stays off', SQLERRM;
  END;
END
$grant$;
