-- Slack managed apps, step B: the one-use state for an install callback. Only a hash of the state is kept; consuming it is one
-- DELETE ... RETURNING, so two callers at once get one success and one "no such state". Same ownership and grant rules as 0022.
CREATE TABLE slack_managed_oauth_states (
  state_hash text PRIMARY KEY CHECK (state_hash ~ '^[0-9a-f]{64}$'),
  child_id   uuid NOT NULL REFERENCES slack_managed_children (id),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- A child that is fenced (its account or bot ended, or a retire began) never installs again: no link, no state, no activation.
CREATE FUNCTION slack_managed_retiring(p_child uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT coalesce((SELECT fenced_at IS NOT NULL FROM slack_managed_children WHERE id = p_child), true)
$f$;

-- That an install link was ever shown for a child, kept for good: a retire then has to prove an uninstall, not assume none happened.
CREATE TABLE slack_managed_install_links (
  child_id        uuid PRIMARY KEY REFERENCES slack_managed_children (id),
  first_issued_at timestamptz NOT NULL DEFAULT now()
);

-- admin: shows an install link for a child that is waiting for one.
CREATE FUNCTION slack_managed_issue_state(p_child uuid, p_hash text, p_ttl_seconds integer)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE c slack_managed_children%ROWTYPE;
BEGIN
  SELECT * INTO c FROM slack_managed_children WHERE id = p_child FOR UPDATE;
  IF NOT FOUND OR c.fenced_at IS NOT NULL OR c.state NOT IN ('awaiting_install_approval', 'verifying_install', 'disabled') OR slack_managed_retiring(p_child) THEN
    RAISE EXCEPTION 'slack managed: that child is not waiting for an install' USING ERRCODE = '42501';
  END IF;
  DELETE FROM slack_managed_oauth_states WHERE child_id = p_child OR expires_at <= now();
  INSERT INTO slack_managed_install_links (child_id) VALUES (p_child) ON CONFLICT DO NOTHING;
  INSERT INTO slack_managed_oauth_states (state_hash, child_id, expires_at)
    VALUES (p_hash, p_child, now() + make_interval(secs => least(greatest(p_ttl_seconds, 60), 3600)));
END
$f$;

-- manager: spends a state. Raises 'replayed_code' when there is none (never issued, or already spent); returns NULL when it had
-- run out (the row is still removed) or when the child is being retired.
CREATE FUNCTION slack_managed_consume_state(p_hash text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE v_child uuid; v_expires timestamptz;
BEGIN
  DELETE FROM slack_managed_oauth_states WHERE state_hash = p_hash RETURNING child_id, expires_at INTO v_child, v_expires;
  IF v_child IS NULL THEN RAISE EXCEPTION 'replayed_code' USING ERRCODE = '42501'; END IF;
  IF v_expires <= now() OR slack_managed_retiring(v_child) THEN RETURN NULL; END IF;
  RETURN v_child;
END
$f$;

-- manager: spend an approval for a child that is still as it was read (state, generation, app id), so a decision made from an older
-- snapshot cannot be acted on. A retire fences the child in the same transaction (generation up, no install, no activation) and
-- drops any install link still outstanding. Later retire steps need approvals at the new generation, like a fence from the account.
CREATE FUNCTION slack_managed_begin_at(p_approval uuid, p_state text, p_generation integer, p_app_id text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE a slack_managed_approvals%ROWTYPE; c slack_managed_children%ROWTYPE; v_exec uuid;
BEGIN
  SELECT * INTO a FROM slack_managed_approvals WHERE id = p_approval;
  IF NOT FOUND THEN RAISE EXCEPTION 'slack managed: no such approval' USING ERRCODE = '42501'; END IF;
  SELECT * INTO c FROM slack_managed_children WHERE id = a.child_id FOR UPDATE;
  IF c.state <> p_state OR c.generation <> p_generation OR c.app_id IS DISTINCT FROM p_app_id THEN
    RAISE EXCEPTION 'slack managed: the child changed since it was read' USING ERRCODE = '40001';
  END IF;
  v_exec := slack_managed_begin(p_approval);
  IF a.action = 'retire' THEN
    DELETE FROM slack_managed_oauth_states WHERE child_id = c.id;
    IF c.fenced_at IS NULL THEN UPDATE slack_managed_children SET fenced_at = now(), generation = generation + 1 WHERE id = c.id; END IF;
  END IF;
  RETURN v_exec;
END
$f$;

DO $path$
DECLARE f text;
BEGIN
  FOR f IN SELECT p.oid::regprocedure::text FROM pg_proc p WHERE p.pronamespace = current_schema()::regnamespace AND p.proname IN ('slack_managed_issue_state', 'slack_managed_consume_state', 'slack_managed_retiring', 'slack_managed_begin_at') LOOP
    EXECUTE format('ALTER FUNCTION %s SET search_path TO %I, pg_temp', f, current_schema());
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;
END
$path$;
REVOKE ALL ON slack_managed_oauth_states, slack_managed_install_links FROM PUBLIC;

-- Hand over and grant, only when the set-up of 0022 worked; otherwise the feature is off and this stays unreachable.
-- A login that is not a superuser needs the owner role for the moment (the marker table is the owner's); it is given back after, and
-- the failure path gets it again, because the subtransaction that rolled back took the grant with it.
DO $grant$
DECLARE v_super boolean; v_member boolean; v_ready boolean;
BEGIN
  SELECT rolsuper INTO v_super FROM pg_roles WHERE rolname = current_user;
  v_member := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'slack_managed_owner') AND pg_has_role(current_user, 'slack_managed_owner', 'MEMBER');
  BEGIN
    IF NOT v_super AND NOT v_member THEN EXECUTE format('GRANT slack_managed_owner TO %I', current_user); END IF;
    SELECT ready INTO v_ready FROM slack_managed_meta;
    IF v_ready THEN
      EXECUTE format('GRANT CREATE ON SCHEMA %I TO slack_managed_owner', current_schema());
      GRANT EXECUTE ON FUNCTION slack_managed_issue_state(uuid, text, integer) TO slack_managed_admin;
      GRANT EXECUTE ON FUNCTION slack_managed_consume_state(text), slack_managed_begin_at(uuid, text, integer, text) TO slack_managed_manager;
      GRANT SELECT ON slack_managed_install_links TO slack_managed_manager;
      ALTER TABLE slack_managed_oauth_states OWNER TO slack_managed_owner;
      ALTER TABLE slack_managed_install_links OWNER TO slack_managed_owner;
      ALTER FUNCTION slack_managed_begin_at(uuid, text, integer, text) OWNER TO slack_managed_owner;
      ALTER FUNCTION slack_managed_issue_state(uuid, text, integer) OWNER TO slack_managed_owner;
      ALTER FUNCTION slack_managed_consume_state(text) OWNER TO slack_managed_owner;
      ALTER FUNCTION slack_managed_retiring(uuid) OWNER TO slack_managed_owner;
      EXECUTE format('REVOKE CREATE ON SCHEMA %I FROM slack_managed_owner', current_schema());
    END IF;
    IF NOT v_super AND NOT v_member THEN EXECUTE format('REVOKE slack_managed_owner FROM %I', current_user); END IF;
  EXCEPTION WHEN insufficient_privilege OR undefined_object THEN
    BEGIN
      IF NOT v_super AND NOT v_member THEN EXECUTE format('GRANT slack_managed_owner TO %I', current_user); END IF;
      UPDATE slack_managed_meta SET ready = false, detail = SQLERRM;
      IF NOT v_super AND NOT v_member THEN EXECUTE format('REVOKE slack_managed_owner FROM %I', current_user); END IF;
      RAISE WARNING 'slack managed apps: not set up for the install state, the feature stays off';
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'slack managed apps: could not record that the install state is not set up';
    END;
  END;
END
$grant$;
