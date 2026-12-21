-- Slack managed apps, step B: the install callback. A one-use state is tied to the exact approval that issued the link; spending the state,
-- checking the approval and writing the checkpoint are ONE transaction (slack_managed_begin_install), before any code is exchanged.
-- Only a hash of the state is kept. Same ownership and grant rules as 0022.

-- A login that is not a superuser needs the owner role for the whole migration (the tables below reference the owner's tables, and
-- the handover at the end needs it). It is arranged first and given back last. If it cannot be arranged, the migration stops: there is no
-- half-set-up state with a ready marker that promises grants that are not there.
DO $lend$
DECLARE v_super boolean;
BEGIN
  SELECT rolsuper INTO v_super FROM pg_roles WHERE rolname = current_user;
  PERFORM set_config('archie.lent_0024', 'no', true);
  -- Decided from the catalogs alone. The migrator must be able to USE the owner role's privileges and SET ROLE to it (ownership transfer needs both;
  -- before PostgreSQL 16 membership is both). A migrator with no membership at all is lent it here and returned after; one with a membership that
  -- lacks SET is refused, not changed: its existing grant is not ours to alter. Supported delegation: GRANT slack_managed_owner TO <migrator> WITH INHERIT TRUE, SET TRUE.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'slack_managed_owner') AND NOT v_super THEN
    IF NOT pg_has_role(current_user, 'slack_managed_owner', 'MEMBER') THEN
      EXECUTE format('GRANT slack_managed_owner TO %I', current_user);
      PERFORM set_config('archie.lent_0024', 'yes', true);
    END IF;
    IF NOT pg_has_role(current_user, 'slack_managed_owner', 'USAGE')
       OR NOT pg_has_role(current_user, 'slack_managed_owner', CASE WHEN current_setting('server_version_num')::int >= 160000 THEN 'SET' ELSE 'MEMBER' END) THEN
      RAISE EXCEPTION 'slack managed: the migrator needs the owner role with INHERIT and SET to hand over the objects';
    END IF;
  END IF;
END
$lend$;

CREATE TABLE slack_managed_oauth_states (
  state_hash  text PRIMARY KEY CHECK (state_hash ~ '^[0-9a-f]{64}$'),
  child_id    uuid NOT NULL REFERENCES slack_managed_children (id),
  approval_id uuid NOT NULL REFERENCES slack_managed_approvals (id),
  generation  integer NOT NULL,
  expires_at  timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- That an install link was ever shown for a child, kept for good: a retire then has to prove an uninstall, not assume none happened.
CREATE TABLE slack_managed_install_links (
  child_id        uuid PRIMARY KEY REFERENCES slack_managed_children (id),
  first_issued_at timestamptz NOT NULL DEFAULT now()
);

-- A child that is fenced (its account or bot ended, or a retire began) never installs again.
CREATE FUNCTION slack_managed_retiring(p_child uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT coalesce((SELECT fenced_at IS NOT NULL FROM slack_managed_children WHERE id = p_child), true)
$f$;

-- admin: shows an install link for a child that is waiting for its install, tied to the approved, unspent request_install it was issued for.
CREATE FUNCTION slack_managed_issue_state(p_child uuid, p_hash text, p_ttl_seconds integer, p_approval uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE c slack_managed_children%ROWTYPE; a slack_managed_approvals%ROWTYPE;
BEGIN
  SELECT * INTO c FROM slack_managed_children WHERE id = p_child FOR UPDATE;
  SELECT * INTO a FROM slack_managed_approvals WHERE id = p_approval;
  IF NOT FOUND OR c.id IS NULL OR c.fenced_at IS NOT NULL OR c.state <> 'verifying_install' OR c.pending_op IS NOT NULL
     OR a.child_id <> c.id OR a.action <> 'request_install' OR a.generation <> c.generation OR a.expires_at <= now()
     OR a.manifest_digest <> c.manifest_digest OR EXISTS (SELECT 1 FROM slack_managed_consumptions k WHERE k.approval_id = a.id) THEN
    RAISE EXCEPTION 'slack managed: that child is not waiting for this install' USING ERRCODE = '42501';
  END IF;
  DELETE FROM slack_managed_oauth_states WHERE child_id = p_child OR expires_at <= now();
  INSERT INTO slack_managed_install_links (child_id) VALUES (p_child) ON CONFLICT DO NOTHING;
  INSERT INTO slack_managed_oauth_states (state_hash, child_id, approval_id, generation, expires_at)
    VALUES (p_hash, p_child, p_approval, c.generation, now() + make_interval(secs => least(greatest(p_ttl_seconds, 60), 3600)));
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

-- manager: a create whose result could not be recorded, but whose app id Slack gave: abandon the operation and keep the id, in one statement.
CREATE FUNCTION slack_managed_abandon_known(p_begin uuid, p_app_id text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE b slack_managed_executions%ROWTYPE; c slack_managed_children%ROWTYPE; v_exec uuid;
BEGIN
  IF p_app_id IS NULL OR p_app_id !~ '^[A-Z0-9]{3,32}$' THEN RAISE EXCEPTION 'slack managed: not an app id' USING ERRCODE = '22023'; END IF;
  SELECT * INTO b FROM slack_managed_executions WHERE id = p_begin AND kind = 'begin';
  IF NOT FOUND THEN RAISE EXCEPTION 'slack managed: no such operation' USING ERRCODE = '42501'; END IF;
  SELECT * INTO c FROM slack_managed_children WHERE id = b.child_id FOR UPDATE;
  IF c.app_id IS NOT NULL THEN RAISE EXCEPTION 'slack managed: the child already has an app id' USING ERRCODE = '40001'; END IF;
  -- the operation is pending, or recovery has already abandoned this very create (a late reply): then only the id is attached, to the child that
  -- is waiting in create_unknown with no id, for the same generation. Nothing is resent and no state moves except create_unknown stays.
  IF NOT ((c.pending_op IS NOT DISTINCT FROM p_begin AND c.state = 'creating')
       OR (c.pending_op IS NULL AND c.state = 'create_unknown' AND c.generation = b.generation
           AND b.approval_id = (SELECT e.approval_id FROM slack_managed_executions e WHERE e.child_id = c.id AND e.kind = 'begin' AND e.state_from = 'creating' ORDER BY e.created_at DESC, e.id DESC LIMIT 1)
           AND EXISTS (SELECT 1 FROM slack_managed_executions r WHERE r.child_id = c.id AND r.kind = 'result' AND r.approval_id = b.approval_id AND r.outcome = 'unknown')))
  THEN RAISE EXCEPTION 'slack managed: that operation is not a create waiting for its id' USING ERRCODE = '40001'; END IF;
  INSERT INTO slack_managed_executions (child_id, approval_id, kind, generation, state_from, state_to, provider_write_possible, outcome, app_id, receipt)
    VALUES (c.id, b.approval_id, 'result', b.generation, c.state, 'create_unknown', true, 'unknown', p_app_id, '{}'::jsonb) RETURNING id INTO v_exec;
  UPDATE slack_managed_children SET state = 'create_unknown', app_id = p_app_id, pending_op = NULL WHERE id = c.id;
  RETURN v_exec;
END
$f$;

-- manager: the install callback's first step. Spends the state (raises 'replayed_code' if there is none), and in the same transaction checks
-- that the approval it was issued for is still unspent, current and for the manifest the child has registered, and writes the checkpoint.
-- Returns {"begin": <operation id>, "approval": <approval id>} or {"reason": "expired_state" | "wrong_app" | "not_approved" | "wrong_manifest"} (the state is spent either way).
CREATE FUNCTION slack_managed_begin_install(p_hash text, p_child uuid, p_env text, p_workspace text, p_manager_app text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE s slack_managed_oauth_states%ROWTYPE; c slack_managed_children%ROWTYPE; a slack_managed_approvals%ROWTYPE; v_exec uuid;
BEGIN
  -- a manager of another environment, workspace or app spends nothing: neither the state nor the approval
  -- the child is locked first, as in issue and fence, so a replacement racing the callback cannot deadlock with it
  SELECT * INTO c FROM slack_managed_children WHERE id = p_child FOR UPDATE;
  IF NOT FOUND OR p_env IS NULL OR p_workspace IS NULL OR p_manager_app IS NULL
     OR c.environment IS DISTINCT FROM p_env OR c.workspace_id IS DISTINCT FROM p_workspace OR c.manager_app_id IS DISTINCT FROM p_manager_app THEN
    RETURN jsonb_build_object('reason', 'not_approved');
  END IF;
  DELETE FROM slack_managed_oauth_states WHERE state_hash = p_hash RETURNING * INTO s;
  IF s.state_hash IS NULL THEN RAISE EXCEPTION 'replayed_code' USING ERRCODE = '42501'; END IF;
  IF s.expires_at <= now() THEN RETURN jsonb_build_object('reason', 'expired_state'); END IF;
  IF s.child_id <> p_child THEN RETURN jsonb_build_object('reason', 'wrong_app'); END IF;
  SELECT * INTO c FROM slack_managed_children WHERE id = s.child_id FOR UPDATE;
  SELECT * INTO a FROM slack_managed_approvals WHERE id = s.approval_id;
  IF c.fenced_at IS NOT NULL OR c.state <> 'verifying_install' OR c.pending_op IS NOT NULL OR c.generation <> s.generation OR a.generation <> s.generation
     OR a.expires_at <= now() OR EXISTS (SELECT 1 FROM slack_managed_consumptions k WHERE k.approval_id = a.id) THEN
    RETURN jsonb_build_object('reason', 'not_approved');
  END IF;
  IF a.manifest_digest <> c.manifest_digest THEN RETURN jsonb_build_object('reason', 'wrong_manifest'); END IF;
  v_exec := slack_managed_begin_at(a.id, c.state, c.generation, c.app_id);
  RETURN jsonb_build_object('begin', v_exec, 'approval', a.id);
END
$f$;

-- finish: the icon digest advances only when the artwork was applied.
CREATE OR REPLACE FUNCTION slack_managed_finish(p_begin uuid, p_expect_state text, p_expect_generation integer, p_outcome text, p_to_state text,
    p_app_id text, p_receipt jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE b slack_managed_executions%ROWTYPE; c slack_managed_children%ROWTYPE; i slack_managed_intents%ROWTYPE; v_late boolean; v_exec uuid;
BEGIN
  SELECT * INTO b FROM slack_managed_executions WHERE id = p_begin AND kind = 'begin';
  IF NOT FOUND THEN RAISE EXCEPTION 'slack managed: no such operation' USING ERRCODE = '42501'; END IF;
  SELECT * INTO c FROM slack_managed_children WHERE id = b.child_id FOR UPDATE;
  v_late := c.fenced_at IS NOT NULL AND p_expect_generation = b.generation;
  IF c.pending_op IS DISTINCT FROM p_begin OR c.state <> p_expect_state OR NOT (c.generation = p_expect_generation OR v_late) THEN
    RAISE EXCEPTION 'slack managed: the child changed under this operation' USING ERRCODE = '40001';
  END IF;
  SELECT n.* INTO i FROM slack_managed_approvals a JOIN slack_managed_intents n ON n.id = a.intent_id WHERE a.id = b.approval_id;
  IF NOT coalesce((p_to_state = c.state AND p_outcome IN ('unknown', 'failed_before_send', 'refused') AND NOT (i.action = 'create' AND p_outcome IN ('unknown', 'refused')))
      OR (c.fenced_at IS NOT NULL AND i.action = 'request_install' AND p_to_state = c.state AND p_outcome = 'installed')
      OR EXISTS (SELECT 1 FROM slack_managed_steps s WHERE s.action = i.action AND s.from_state = c.state AND s.to_state = p_to_state AND s.outcome = p_outcome), false) THEN
    RAISE EXCEPTION 'slack managed: % cannot go from % to % with %', i.action, c.state, p_to_state, p_outcome USING ERRCODE = '42501';
  END IF;
  IF c.fenced_at IS NOT NULL AND p_to_state <> c.state AND p_to_state IN ('active', 'verifying_install') THEN
    RAISE EXCEPTION 'slack managed: the child is fenced' USING ERRCODE = '42501';
  END IF;
  IF (p_outcome IN ('created', 'updated', 'installed', 'uninstalled', 'deleted') AND p_app_id IS NULL)
      OR (p_app_id IS NOT NULL AND c.app_id IS NOT NULL AND p_app_id <> c.app_id)
      OR (p_app_id IS NOT NULL AND i.action = 'create' AND p_outcome <> 'created') THEN
    RAISE EXCEPTION 'slack managed: the app id does not match the operation' USING ERRCODE = '42501';
  END IF;
  IF NOT slack_managed_receipt_ok(coalesce(p_receipt, '{}'::jsonb)) THEN RAISE EXCEPTION 'slack managed: the receipt has other fields' USING ERRCODE = '22023'; END IF;
  INSERT INTO slack_managed_executions (child_id, approval_id, kind, generation, state_from, state_to, provider_write_possible, outcome, app_id, receipt)
    VALUES (c.id, b.approval_id, 'result', b.generation, c.state, p_to_state, p_outcome <> 'failed_before_send', p_outcome, p_app_id, coalesce(p_receipt, '{}'::jsonb))
    RETURNING id INTO v_exec;
  -- a refused or unclear artwork write leaves the last confirmed icon registered (the receipt says so)
  IF p_outcome IN ('created', 'updated') THEN
    UPDATE slack_managed_children SET manifest_revision = i.manifest_revision, manifest_digest = i.manifest_digest, icon_digest = CASE WHEN p_receipt->>'error_code' = 'icon_not_applied' THEN icon_digest ELSE i.icon_digest END WHERE id = c.id;
  END IF;
  UPDATE slack_managed_children SET state = p_to_state, app_id = coalesce(app_id, p_app_id), pending_op = NULL WHERE id = c.id;
  RETURN v_exec;
END
$f$;

DO $path$
DECLARE f text;
BEGIN
  FOR f IN SELECT p.oid::regprocedure::text FROM pg_proc p WHERE p.pronamespace = current_schema()::regnamespace
           AND p.proname IN ('slack_managed_issue_state', 'slack_managed_begin_install', 'slack_managed_retiring', 'slack_managed_begin_at', 'slack_managed_finish', 'slack_managed_abandon_known') LOOP
    EXECUTE format('ALTER FUNCTION %s SET search_path TO %I, pg_temp', f, current_schema());
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;
END
$path$;
REVOKE ALL ON slack_managed_oauth_states, slack_managed_install_links FROM PUBLIC;

-- Hand over and grant, only when the set-up of 0022 worked. Any failure stops the migration; nothing here is caught.
DO $grant$
DECLARE v_ready boolean;
BEGIN
  SELECT ready INTO v_ready FROM slack_managed_meta;
  IF v_ready THEN
    EXECUTE format('GRANT CREATE ON SCHEMA %I TO slack_managed_owner', current_schema());
    GRANT EXECUTE ON FUNCTION slack_managed_issue_state(uuid, text, integer, uuid) TO slack_managed_admin;
    GRANT EXECUTE ON FUNCTION slack_managed_begin_install(text, uuid, text, text, text), slack_managed_begin_at(uuid, text, integer, text), slack_managed_abandon_known(uuid, text) TO slack_managed_manager;
    GRANT SELECT ON slack_managed_install_links TO slack_managed_manager;
    ALTER TABLE slack_managed_oauth_states OWNER TO slack_managed_owner;
    ALTER TABLE slack_managed_install_links OWNER TO slack_managed_owner;
    ALTER FUNCTION slack_managed_begin_at(uuid, text, integer, text) OWNER TO slack_managed_owner;
    ALTER FUNCTION slack_managed_issue_state(uuid, text, integer, uuid) OWNER TO slack_managed_owner;
    ALTER FUNCTION slack_managed_begin_install(text, uuid, text, text, text) OWNER TO slack_managed_owner;
    ALTER FUNCTION slack_managed_abandon_known(uuid, text) OWNER TO slack_managed_owner;
    ALTER FUNCTION slack_managed_retiring(uuid) OWNER TO slack_managed_owner;
    EXECUTE format('REVOKE CREATE ON SCHEMA %I FROM slack_managed_owner', current_schema());
  END IF;
  IF current_setting('archie.lent_0024', true) = 'yes' THEN
    EXECUTE format('REVOKE slack_managed_owner FROM %I', current_user);
  END IF;
END
$grant$;
