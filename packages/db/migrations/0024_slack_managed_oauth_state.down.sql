-- Dropping what the owner holds needs the owner role for the moment; it is given back after, and only if it was lent here.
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
-- finish goes back to what 0022 had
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
  IF p_outcome IN ('created', 'updated') THEN
    UPDATE slack_managed_children SET manifest_revision = i.manifest_revision, manifest_digest = i.manifest_digest, icon_digest = i.icon_digest WHERE id = c.id;
  END IF;
  UPDATE slack_managed_children SET state = p_to_state, app_id = coalesce(app_id, p_app_id), pending_op = NULL WHERE id = c.id;
  RETURN v_exec;
END
$f$;
DO $p$ BEGIN EXECUTE format('ALTER FUNCTION slack_managed_finish(uuid, text, integer, text, text, text, jsonb) SET search_path TO %I, pg_temp', current_schema()); END $p$;
DROP FUNCTION slack_managed_begin_install(text, uuid, text, text, text);
DROP FUNCTION slack_managed_issue_state(uuid, text, integer, uuid);
DROP FUNCTION slack_managed_abandon_known(uuid, text);
DROP FUNCTION slack_managed_begin_at(uuid, text, integer, text);
DROP FUNCTION slack_managed_retiring(uuid);
DROP TABLE slack_managed_install_links;
DROP TABLE slack_managed_oauth_states;
DO $give$
BEGIN
  IF current_setting('archie.lent_0024', true) = 'yes' THEN
    EXECUTE format('REVOKE slack_managed_owner FROM %I', current_user);
  END IF;
END
$give$;
