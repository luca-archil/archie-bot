-- Slack managed apps, step A: the registry, the intent -> approval -> execution record, quota slots and the
-- roles that may touch them. Dormant: nothing reads or writes these tables until ARCHIE_SLACK_MANAGED is on.
--
-- Who may do what (the tests run this matrix as the real roles):
--   slack_managed_owner    NOLOGIN. Owns every object below. No runtime login is a member.
--   slack_managed_admin    may call request_intent and approve; reads children, intents, approvals.
--   slack_managed_manager  may call begin, finish, release_slot; reads everything.
--   slack_managed_receiver reads the route view only.   slack_managed_sender reads the route view only.
--   slack_managed_runtime  reads the route view only (the ordinary archie services).
-- No role gets INSERT, UPDATE, DELETE or TRUNCATE on any table: every write goes through a SECURITY DEFINER
-- function owned by slack_managed_owner, with the search path pinned and EXECUTE revoked from PUBLIC.
-- If the migrating login cannot create roles or hand over ownership, nothing below is created and a one-row
-- marker says so; the feature must stay off until an operator with the right to do it runs this again.

CREATE TABLE slack_managed_meta (
  id       boolean PRIMARY KEY DEFAULT true CHECK (id),
  ready    boolean NOT NULL,
  detail   text
);

DO $setup$
BEGIN
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'slack_managed_owner') THEN CREATE ROLE slack_managed_owner NOLOGIN NOINHERIT; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'slack_managed_admin') THEN CREATE ROLE slack_managed_admin NOLOGIN NOINHERIT; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'slack_managed_manager') THEN CREATE ROLE slack_managed_manager NOLOGIN NOINHERIT; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'slack_managed_receiver') THEN CREATE ROLE slack_managed_receiver NOLOGIN NOINHERIT; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'slack_managed_sender') THEN CREATE ROLE slack_managed_sender NOLOGIN NOINHERIT; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'slack_managed_runtime') THEN CREATE ROLE slack_managed_runtime NOLOGIN NOINHERIT; END IF;
    -- the migrator must be able to hand objects to the owner (a superuser, or a member with SET)
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO slack_managed_owner, slack_managed_admin, slack_managed_manager, slack_managed_receiver, slack_managed_sender, slack_managed_runtime', current_schema());
    EXECUTE format('GRANT CREATE ON SCHEMA %I TO slack_managed_owner', current_schema());
    INSERT INTO slack_managed_meta (ready, detail) VALUES (true, NULL);
  EXCEPTION WHEN insufficient_privilege THEN
    INSERT INTO slack_managed_meta (ready, detail) VALUES (false, 'the migrating login could not create roles or grant on the schema');
    RAISE WARNING 'slack managed apps: roles not created (%), the feature stays off', SQLERRM;
  END;
END
$setup$;

-- Everything after this point is created by the migrator and handed to the owner at the end, only when ready.

CREATE TABLE slack_managed_settings (
  key    text PRIMARY KEY,
  value  integer NOT NULL CHECK (value >= 0)
);
INSERT INTO slack_managed_settings (key, value) VALUES ('max_open_slots', 3);

CREATE TABLE slack_managed_transitions (
  from_state  text NOT NULL,
  to_state    text NOT NULL,
  needs_proof boolean NOT NULL,
  PRIMARY KEY (from_state, to_state)
);
-- needs_proof: the step is only legal with an execution record that proves the provider outcome.
INSERT INTO slack_managed_transitions (from_state, to_state, needs_proof) VALUES
  ('creating', 'create_unknown', false),
  ('creating', 'awaiting_install_approval', true),
  ('creating', 'retired', true),
  ('create_unknown', 'awaiting_install_approval', true),
  ('create_unknown', 'retired', true),
  ('awaiting_install_approval', 'verifying_install', false),
  ('awaiting_install_approval', 'disabled', false),
  ('awaiting_install_approval', 'uninstall_pending', false),
  ('awaiting_install_approval', 'delete_pending', false),
  ('verifying_install', 'active', true),
  ('verifying_install', 'awaiting_install_approval', false),
  ('verifying_install', 'disabled', false),
  ('active', 'disabled', false),
  ('disabled', 'verifying_install', false),
  ('disabled', 'uninstall_pending', false),
  ('uninstall_pending', 'delete_pending', true),
  ('delete_pending', 'retired', true);

CREATE TABLE slack_managed_children (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  environment     text NOT NULL CHECK (environment IN ('dev', 'prod')),
  workspace_id    text NOT NULL CHECK (workspace_id ~ '^[A-Z0-9]{3,32}$'),
  manager_app_id  text NOT NULL CHECK (manager_app_id ~ '^[A-Z0-9]{3,32}$'),
  owner_id        uuid NOT NULL,   -- deliberately no foreign key: deleting the account must not delete this record
  bot_id          uuid NOT NULL,
  route_id        text NOT NULL UNIQUE CHECK (route_id ~ '^[a-z0-9]{26,64}$'),
  name_key        text NOT NULL CHECK (name_key <> ''),
  app_id          text CHECK (app_id ~ '^[A-Z0-9]{3,32}$'),
  client_id       text,
  bot_user_id     text CHECK (bot_user_id ~ '^[A-Z0-9]{3,32}$'),
  installation_id text,
  grant_scopes    text[],
  manifest_revision integer NOT NULL CHECK (manifest_revision > 0),
  manifest_digest text NOT NULL CHECK (manifest_digest ~ '^[0-9a-f]{64}$'),
  icon_digest     text CHECK (icon_digest ~ '^[0-9a-f]{64}$'),
  state           text NOT NULL DEFAULT 'creating' CHECK (state IN ('creating', 'create_unknown', 'awaiting_install_approval',
                    'verifying_install', 'active', 'disabled', 'uninstall_pending', 'delete_pending', 'retired')),
  generation      integer NOT NULL DEFAULT 1 CHECK (generation > 0),
  fenced_at       timestamptz,     -- set when the local bot or user is gone: no ingress, no sends, cleanup pending
  pending_op      uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (environment, workspace_id, app_id),
  UNIQUE (id, owner_id, bot_id, environment, workspace_id, manager_app_id)
);
-- One current child per bot; a retired child frees the bot. A name key is reserved until the child is retired.
CREATE UNIQUE INDEX slack_managed_children_bot_idx ON slack_managed_children (bot_id) WHERE state <> 'retired';
CREATE UNIQUE INDEX slack_managed_children_name_idx ON slack_managed_children (environment, workspace_id, name_key) WHERE state <> 'retired';

-- 1. Requested intent: what an owner asked for. Carries no authority.
CREATE TABLE slack_managed_intents (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  child_id        uuid NOT NULL,
  owner_id        uuid NOT NULL,
  bot_id          uuid NOT NULL,
  environment     text NOT NULL,
  workspace_id    text NOT NULL,
  manager_app_id  text NOT NULL,
  action          text NOT NULL CHECK (action IN ('create', 'update', 'request_install', 'retire')),
  origin          text NOT NULL DEFAULT 'owner' CHECK (origin IN ('owner', 'fence')),
  generation      integer NOT NULL,
  manifest_digest text NOT NULL CHECK (manifest_digest ~ '^[0-9a-f]{64}$'),
  icon_digest     text CHECK (icon_digest ~ '^[0-9a-f]{64}$'),
  requested_by    uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (child_id, owner_id, bot_id, environment, workspace_id, manager_app_id)
    REFERENCES slack_managed_children (id, owner_id, bot_id, environment, workspace_id, manager_app_id),
  UNIQUE (id, child_id, owner_id, bot_id, environment, workspace_id, manager_app_id, action, generation, manifest_digest)
);

-- 2. Independently approved intent: bound to the same tuple, generation and digests by a composite key.
CREATE TABLE slack_managed_approvals (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  intent_id       uuid NOT NULL UNIQUE,
  child_id        uuid NOT NULL,
  owner_id        uuid NOT NULL,
  bot_id          uuid NOT NULL,
  environment     text NOT NULL,
  workspace_id    text NOT NULL,
  manager_app_id  text NOT NULL,
  action          text NOT NULL,
  generation      integer NOT NULL,
  manifest_digest text NOT NULL,
  approver_slack_user_id text NOT NULL CHECK (approver_slack_user_id ~ '^[A-Z0-9]{3,32}$'),
  expires_at      timestamptz NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (intent_id, child_id, owner_id, bot_id, environment, workspace_id, manager_app_id, action, generation, manifest_digest)
    REFERENCES slack_managed_intents (id, child_id, owner_id, bot_id, environment, workspace_id, manager_app_id, action, generation, manifest_digest),
  UNIQUE (id, child_id, generation)
);

-- 3. Manager execution evidence: append-only. 'begin' is written, with the approval consumed, before any provider call.
CREATE TABLE slack_managed_consumptions (
  approval_id     uuid PRIMARY KEY REFERENCES slack_managed_approvals (id),
  consumed_at     timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE slack_managed_executions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  child_id        uuid NOT NULL REFERENCES slack_managed_children (id),
  approval_id     uuid REFERENCES slack_managed_approvals (id),
  kind            text NOT NULL CHECK (kind IN ('begin', 'result', 'reconcile')),
  generation      integer NOT NULL,
  state_from      text,
  state_to        text,
  provider_write_possible boolean NOT NULL DEFAULT false,
  outcome         text NOT NULL CHECK (outcome IN ('started', 'created', 'updated', 'installed', 'uninstalled', 'deleted',
                    'failed_before_send', 'unknown', 'proven_absent', 'proven_present', 'refused')),
  app_id          text,
  receipt         jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (kind <> 'begin' OR (approval_id IS NOT NULL AND provider_write_possible))
);
CREATE INDEX slack_managed_executions_child_idx ON slack_managed_executions (child_id, created_at);

-- Quota slots: a create holds one until the outcome is proven; a lost receipt never frees it.
CREATE TABLE slack_managed_slots (
  child_id        uuid PRIMARY KEY REFERENCES slack_managed_children (id),
  environment     text NOT NULL,
  workspace_id    text NOT NULL,
  released_at     timestamptz,
  released_by     uuid REFERENCES slack_managed_executions (id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK ((released_at IS NULL) = (released_by IS NULL))
);

-- The only thing the receiver, sender and ordinary runtime can read: no digests, client ids or scopes.
CREATE VIEW slack_managed_routes AS
  SELECT id AS child_id, route_id, environment, workspace_id, app_id, bot_user_id, owner_id, bot_id, state, generation, fenced_at
  FROM slack_managed_children;

-- Guards -------------------------------------------------------------------------------------------------

CREATE FUNCTION slack_managed_no_change() RETURNS trigger LANGUAGE plpgsql AS $f$
BEGIN RAISE EXCEPTION 'slack managed: % is append-only', TG_TABLE_NAME USING ERRCODE = '42501'; END
$f$;
CREATE TRIGGER slack_managed_intents_ro BEFORE UPDATE OR DELETE ON slack_managed_intents FOR EACH ROW EXECUTE FUNCTION slack_managed_no_change();
CREATE TRIGGER slack_managed_approvals_ro BEFORE UPDATE OR DELETE ON slack_managed_approvals FOR EACH ROW EXECUTE FUNCTION slack_managed_no_change();
CREATE TRIGGER slack_managed_consumptions_ro BEFORE UPDATE OR DELETE ON slack_managed_consumptions FOR EACH ROW EXECUTE FUNCTION slack_managed_no_change();
CREATE TRIGGER slack_managed_executions_ro BEFORE UPDATE OR DELETE ON slack_managed_executions FOR EACH ROW EXECUTE FUNCTION slack_managed_no_change();
CREATE TRIGGER slack_managed_children_nodelete BEFORE DELETE ON slack_managed_children FOR EACH ROW EXECUTE FUNCTION slack_managed_no_change();
CREATE TRIGGER slack_managed_slots_nodelete BEFORE DELETE ON slack_managed_slots FOR EACH ROW EXECUTE FUNCTION slack_managed_no_change();
CREATE TRIGGER slack_managed_trunc BEFORE TRUNCATE ON slack_managed_intents FOR EACH STATEMENT EXECUTE FUNCTION slack_managed_no_change();
CREATE TRIGGER slack_managed_trunc BEFORE TRUNCATE ON slack_managed_approvals FOR EACH STATEMENT EXECUTE FUNCTION slack_managed_no_change();
CREATE TRIGGER slack_managed_trunc BEFORE TRUNCATE ON slack_managed_consumptions FOR EACH STATEMENT EXECUTE FUNCTION slack_managed_no_change();
CREATE TRIGGER slack_managed_trunc BEFORE TRUNCATE ON slack_managed_executions FOR EACH STATEMENT EXECUTE FUNCTION slack_managed_no_change();
CREATE TRIGGER slack_managed_trunc BEFORE TRUNCATE ON slack_managed_children FOR EACH STATEMENT EXECUTE FUNCTION slack_managed_no_change();
CREATE TRIGGER slack_managed_trunc BEFORE TRUNCATE ON slack_managed_slots FOR EACH STATEMENT EXECUTE FUNCTION slack_managed_no_change();

-- A child row is created for a live bot of that owner, and its identity columns never change afterwards;
-- state moves only along a legal edge, one generation at a time on the same row.
CREATE FUNCTION slack_managed_children_guard() RETURNS trigger LANGUAGE plpgsql AS $f$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'creating' OR NEW.generation <> 1 THEN RAISE EXCEPTION 'slack managed: a child starts in creating, generation 1'; END IF;
    IF NOT EXISTS (SELECT 1 FROM bots b JOIN users u ON u.id = b.user_id
                   WHERE b.id = NEW.bot_id AND b.user_id = NEW.owner_id AND b.deleted_at IS NULL AND u.deleting_at IS NULL) THEN
      RAISE EXCEPTION 'slack managed: the bot does not belong to that live owner';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.id <> OLD.id OR NEW.environment <> OLD.environment OR NEW.workspace_id <> OLD.workspace_id OR NEW.manager_app_id <> OLD.manager_app_id
     OR NEW.owner_id <> OLD.owner_id OR NEW.bot_id <> OLD.bot_id OR NEW.route_id <> OLD.route_id OR NEW.name_key <> OLD.name_key THEN
    RAISE EXCEPTION 'slack managed: identity columns are fixed';
  END IF;
  IF OLD.app_id IS NOT NULL AND NEW.app_id IS DISTINCT FROM OLD.app_id THEN RAISE EXCEPTION 'slack managed: the app id is fixed once recorded'; END IF;
  IF OLD.state = 'retired' THEN RAISE EXCEPTION 'slack managed: a retired child is final'; END IF;
  IF NEW.generation < OLD.generation THEN RAISE EXCEPTION 'slack managed: generation never goes down'; END IF;
  IF NEW.state <> OLD.state AND NOT EXISTS (SELECT 1 FROM slack_managed_transitions WHERE from_state = OLD.state AND to_state = NEW.state) THEN
    RAISE EXCEPTION 'slack managed: % to % is not a legal step', OLD.state, NEW.state;
  END IF;
  NEW.updated_at = now();
  RETURN NEW;
END
$f$;
CREATE TRIGGER slack_managed_children_guard BEFORE INSERT OR UPDATE ON slack_managed_children FOR EACH ROW EXECUTE FUNCTION slack_managed_children_guard();

-- Operations: every write goes through one of these (SECURITY DEFINER, owner-owned; search path set below) --------

-- admin: an owner's request. A create also takes the child record, the name reservation and a quota slot.
CREATE FUNCTION slack_managed_request_intent(p_owner uuid, p_bot uuid, p_env text, p_workspace text, p_manager_app text, p_action text,
    p_route_id text, p_name_key text, p_revision integer, p_manifest_digest text, p_icon_digest text, p_requested_by uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE c slack_managed_children%ROWTYPE; v_intent uuid; v_open integer; v_max integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('slack_managed:' || p_env || ':' || p_workspace));
  IF p_action = 'create' THEN
    SELECT value INTO v_max FROM slack_managed_settings WHERE key = 'max_open_slots';
    SELECT count(*) INTO v_open FROM slack_managed_slots WHERE environment = p_env AND workspace_id = p_workspace AND released_at IS NULL;
    IF v_open >= v_max THEN RAISE EXCEPTION 'slack managed: no free creation slot' USING ERRCODE = '53400'; END IF;
    INSERT INTO slack_managed_children (environment, workspace_id, manager_app_id, owner_id, bot_id, route_id, name_key, manifest_revision, manifest_digest, icon_digest)
      VALUES (p_env, p_workspace, p_manager_app, p_owner, p_bot, p_route_id, p_name_key, p_revision, p_manifest_digest, p_icon_digest) RETURNING * INTO c;
    INSERT INTO slack_managed_slots (child_id, environment, workspace_id) VALUES (c.id, p_env, p_workspace);
  ELSE
    SELECT * INTO c FROM slack_managed_children
      WHERE bot_id = p_bot AND owner_id = p_owner AND environment = p_env AND workspace_id = p_workspace AND manager_app_id = p_manager_app AND state <> 'retired' FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'slack managed: no current child for that owner, bot and workspace' USING ERRCODE = '42501'; END IF;
    IF c.fenced_at IS NOT NULL AND p_action <> 'retire' THEN RAISE EXCEPTION 'slack managed: the child is fenced' USING ERRCODE = '42501'; END IF;
  END IF;
  INSERT INTO slack_managed_intents (child_id, owner_id, bot_id, environment, workspace_id, manager_app_id, action, generation, manifest_digest, icon_digest, requested_by)
    VALUES (c.id, c.owner_id, c.bot_id, c.environment, c.workspace_id, c.manager_app_id, p_action, c.generation, p_manifest_digest, p_icon_digest, p_requested_by)
    RETURNING id INTO v_intent;
  RETURN v_intent;
END
$f$;

-- admin: a Slack admin's decision on exactly that intent at the child's current generation.
CREATE FUNCTION slack_managed_approve(p_intent uuid, p_approver text, p_ttl_seconds integer)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE i slack_managed_intents%ROWTYPE; c slack_managed_children%ROWTYPE; v_id uuid;
BEGIN
  SELECT * INTO i FROM slack_managed_intents WHERE id = p_intent;
  IF NOT FOUND THEN RAISE EXCEPTION 'slack managed: no such intent' USING ERRCODE = '42501'; END IF;
  SELECT * INTO c FROM slack_managed_children WHERE id = i.child_id FOR UPDATE;
  IF c.state = 'retired' OR c.generation <> i.generation OR (c.fenced_at IS NOT NULL AND i.action <> 'retire') THEN
    RAISE EXCEPTION 'slack managed: the intent is stale' USING ERRCODE = '42501';
  END IF;
  INSERT INTO slack_managed_approvals (intent_id, child_id, owner_id, bot_id, environment, workspace_id, manager_app_id, action, generation, manifest_digest, approver_slack_user_id, expires_at)
    VALUES (i.id, i.child_id, i.owner_id, i.bot_id, i.environment, i.workspace_id, i.manager_app_id, i.action, i.generation, i.manifest_digest, p_approver,
            now() + make_interval(secs => least(greatest(p_ttl_seconds, 1), 3600)))
    RETURNING id INTO v_id;
  RETURN v_id;
END
$f$;

-- manager: spend the approval and write the checkpoint in one transaction, before any provider call.
CREATE FUNCTION slack_managed_begin(p_approval uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE a slack_managed_approvals%ROWTYPE; c slack_managed_children%ROWTYPE; v_exec uuid;
BEGIN
  SELECT * INTO a FROM slack_managed_approvals WHERE id = p_approval;
  IF NOT FOUND THEN RAISE EXCEPTION 'slack managed: no such approval' USING ERRCODE = '42501'; END IF;
  SELECT * INTO c FROM slack_managed_children WHERE id = a.child_id FOR UPDATE;
  IF a.expires_at <= now() THEN RAISE EXCEPTION 'slack managed: the approval has expired' USING ERRCODE = '42501'; END IF;
  IF c.state = 'retired' OR c.generation <> a.generation OR c.pending_op IS NOT NULL OR (c.fenced_at IS NOT NULL AND a.action <> 'retire') THEN
    RAISE EXCEPTION 'slack managed: the approval no longer fits the child' USING ERRCODE = '42501';
  END IF;
  INSERT INTO slack_managed_consumptions (approval_id) VALUES (a.id);   -- primary key: a second begin fails
  INSERT INTO slack_managed_executions (child_id, approval_id, kind, generation, state_from, provider_write_possible, outcome)
    VALUES (c.id, a.id, 'begin', c.generation, c.state, true, 'started') RETURNING id INTO v_exec;
  UPDATE slack_managed_children SET pending_op = v_exec WHERE id = c.id;
  RETURN v_exec;
END
$f$;

-- manager: record the result and move the state, compare-and-set on state and generation. Moves that need proof
-- of the provider outcome only go through with an outcome that is proof.
CREATE FUNCTION slack_managed_finish(p_begin uuid, p_expect_state text, p_expect_generation integer, p_outcome text, p_to_state text,
    p_app_id text, p_receipt jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE b slack_managed_executions%ROWTYPE; c slack_managed_children%ROWTYPE; t slack_managed_transitions%ROWTYPE; v_exec uuid;
BEGIN
  SELECT * INTO b FROM slack_managed_executions WHERE id = p_begin AND kind = 'begin';
  IF NOT FOUND THEN RAISE EXCEPTION 'slack managed: no such operation' USING ERRCODE = '42501'; END IF;
  SELECT * INTO c FROM slack_managed_children WHERE id = b.child_id FOR UPDATE;
  IF c.pending_op IS DISTINCT FROM p_begin OR c.state <> p_expect_state OR c.generation <> p_expect_generation THEN
    RAISE EXCEPTION 'slack managed: the child changed under this operation' USING ERRCODE = '40001';
  END IF;
  IF p_to_state <> c.state THEN
    SELECT * INTO t FROM slack_managed_transitions WHERE from_state = c.state AND to_state = p_to_state;
    IF NOT FOUND THEN RAISE EXCEPTION 'slack managed: % to % is not a legal step', c.state, p_to_state USING ERRCODE = '42501'; END IF;
    IF t.needs_proof AND p_outcome NOT IN ('created', 'installed', 'uninstalled', 'deleted', 'proven_absent', 'proven_present') THEN
      RAISE EXCEPTION 'slack managed: that step needs proof of the provider outcome' USING ERRCODE = '42501';
    END IF;
  END IF;
  INSERT INTO slack_managed_executions (child_id, approval_id, kind, generation, state_from, state_to, provider_write_possible, outcome, app_id, receipt)
    VALUES (c.id, b.approval_id, 'result', c.generation, c.state, p_to_state, p_outcome <> 'failed_before_send', p_outcome, p_app_id, coalesce(p_receipt, '{}'::jsonb))
    RETURNING id INTO v_exec;
  UPDATE slack_managed_children SET state = p_to_state, app_id = coalesce(app_id, p_app_id), pending_op = NULL WHERE id = c.id;
  RETURN v_exec;
END
$f$;

-- manager: settle a create_unknown child from a read-only lookup that proved the outcome (no pending operation needed).
CREATE FUNCTION slack_managed_reconcile(p_child uuid, p_outcome text, p_app_id text, p_receipt jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE c slack_managed_children%ROWTYPE; v_to text; v_exec uuid;
BEGIN
  SELECT * INTO c FROM slack_managed_children WHERE id = p_child FOR UPDATE;
  IF NOT FOUND OR c.state <> 'create_unknown' OR c.pending_op IS NOT NULL THEN RAISE EXCEPTION 'slack managed: nothing to reconcile' USING ERRCODE = '42501'; END IF;
  IF p_outcome = 'proven_absent' THEN v_to := 'retired';
  ELSIF p_outcome = 'proven_present' AND p_app_id IS NOT NULL THEN v_to := 'awaiting_install_approval';
  ELSE RAISE EXCEPTION 'slack managed: reconcile needs a proven outcome' USING ERRCODE = '42501'; END IF;
  INSERT INTO slack_managed_executions (child_id, kind, generation, state_from, state_to, provider_write_possible, outcome, app_id, receipt)
    VALUES (c.id, 'reconcile', c.generation, c.state, v_to, false, p_outcome, p_app_id, coalesce(p_receipt, '{}'::jsonb)) RETURNING id INTO v_exec;
  UPDATE slack_managed_children SET state = v_to, app_id = coalesce(app_id, p_app_id) WHERE id = c.id;
  RETURN v_exec;
END
$f$;

-- manager: free a slot, only once the child is retired or its create is proven absent.
CREATE FUNCTION slack_managed_release_slot(p_child uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE v_proof uuid;
BEGIN
  SELECT e.id INTO v_proof FROM slack_managed_executions e
    WHERE e.child_id = p_child AND (e.outcome = 'proven_absent' OR e.state_to = 'retired') ORDER BY e.created_at DESC LIMIT 1;
  IF v_proof IS NULL THEN RAISE EXCEPTION 'slack managed: the slot is held until the outcome is proven' USING ERRCODE = '42501'; END IF;
  UPDATE slack_managed_slots SET released_at = now(), released_by = v_proof WHERE child_id = p_child AND released_at IS NULL;
END
$f$;

-- The account's end fences its child in the same transaction: no ingress, no sends, a retire intent waits for the manager.
CREATE FUNCTION slack_managed_fence(p_bot uuid, p_owner uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE r slack_managed_children%ROWTYPE;
BEGIN
  FOR r IN SELECT * FROM slack_managed_children
           WHERE state <> 'retired' AND fenced_at IS NULL AND ((p_bot IS NOT NULL AND bot_id = p_bot) OR (p_owner IS NOT NULL AND owner_id = p_owner)) FOR UPDATE LOOP
    UPDATE slack_managed_children SET fenced_at = now(), generation = generation + 1 WHERE id = r.id;
    INSERT INTO slack_managed_intents (child_id, owner_id, bot_id, environment, workspace_id, manager_app_id, action, origin, generation, manifest_digest, icon_digest)
      VALUES (r.id, r.owner_id, r.bot_id, r.environment, r.workspace_id, r.manager_app_id, 'retire', 'fence', r.generation + 1, r.manifest_digest, r.icon_digest);
  END LOOP;
END
$f$;
CREATE FUNCTION slack_managed_fence_bot() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
  IF TG_OP = 'DELETE' OR NEW.deleted_at IS NOT NULL THEN PERFORM slack_managed_fence(OLD.id, NULL); END IF;
  RETURN NULL;
END
$f$;
CREATE FUNCTION slack_managed_fence_user() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM slack_managed_fence(NULL, OLD.id);
    RETURN OLD; -- this one runs BEFORE DELETE, where returning NULL would silently keep the account
  END IF;
  IF NEW.deleting_at IS NOT NULL THEN PERFORM slack_managed_fence(NULL, OLD.id); END IF;
  RETURN NULL;
END
$f$;
CREATE TRIGGER slack_managed_fence_bot_del AFTER DELETE ON bots FOR EACH ROW EXECUTE FUNCTION slack_managed_fence_bot();
CREATE TRIGGER slack_managed_fence_bot_soft AFTER UPDATE OF deleted_at ON bots FOR EACH ROW WHEN (NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL) EXECUTE FUNCTION slack_managed_fence_bot();
-- BEFORE DELETE, so the bot-cascade does not race the user row; the bot trigger above covers each bot too.
CREATE TRIGGER slack_managed_fence_user_del BEFORE DELETE ON users FOR EACH ROW EXECUTE FUNCTION slack_managed_fence_user();
CREATE TRIGGER slack_managed_fence_user_soft AFTER UPDATE OF deleting_at ON users FOR EACH ROW WHEN (NEW.deleting_at IS NOT NULL AND OLD.deleting_at IS NULL) EXECUTE FUNCTION slack_managed_fence_user();

ALTER FUNCTION slack_managed_children_guard() SECURITY DEFINER;

-- Every function looks in this schema first and in temporary objects last. Unless pg_temp is named, PostgreSQL searches it
-- before everything else for tables, so a caller's temporary table would stand in for the real one. -------------------------
DO $path$
DECLARE f text;
BEGIN
  FOR f IN SELECT p.oid::regprocedure::text FROM pg_proc p WHERE p.pronamespace = current_schema()::regnamespace AND p.proname LIKE 'slack\_managed\_%' LOOP
    EXECUTE format('ALTER FUNCTION %s SET search_path TO %I, pg_temp', f, current_schema());
  END LOOP;
END
$path$;

-- Nobody gets EXECUTE by default ----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION slack_managed_request_intent(uuid, uuid, text, text, text, text, text, text, integer, text, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION slack_managed_approve(uuid, text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION slack_managed_begin(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION slack_managed_finish(uuid, text, integer, text, text, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION slack_managed_reconcile(uuid, text, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION slack_managed_release_slot(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION slack_managed_fence(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION slack_managed_fence_bot() FROM PUBLIC;
REVOKE ALL ON FUNCTION slack_managed_fence_user() FROM PUBLIC;
REVOKE ALL ON FUNCTION slack_managed_children_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION slack_managed_no_change() FROM PUBLIC;
REVOKE ALL ON slack_managed_children, slack_managed_intents, slack_managed_approvals, slack_managed_consumptions, slack_managed_executions,
  slack_managed_slots, slack_managed_settings, slack_managed_transitions, slack_managed_meta, slack_managed_routes FROM PUBLIC;

-- Hand over and grant, only when the roles exist ---------------------------------------------------------------
DO $grant$
DECLARE t text;
BEGIN
  IF NOT (SELECT ready FROM slack_managed_meta) THEN RETURN; END IF;
  FOREACH t IN ARRAY ARRAY['slack_managed_meta', 'slack_managed_settings', 'slack_managed_transitions', 'slack_managed_children', 'slack_managed_intents',
      'slack_managed_approvals', 'slack_managed_consumptions', 'slack_managed_executions', 'slack_managed_slots', 'slack_managed_routes'] LOOP
    EXECUTE format('ALTER TABLE %I OWNER TO slack_managed_owner', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['slack_managed_request_intent(uuid, uuid, text, text, text, text, text, text, integer, text, text, uuid)', 'slack_managed_approve(uuid, text, integer)',
      'slack_managed_begin(uuid)', 'slack_managed_finish(uuid, text, integer, text, text, text, jsonb)', 'slack_managed_reconcile(uuid, text, text, jsonb)',
      'slack_managed_release_slot(uuid)', 'slack_managed_fence(uuid, uuid)', 'slack_managed_fence_bot()', 'slack_managed_fence_user()',
      'slack_managed_children_guard()', 'slack_managed_no_change()'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO slack_managed_owner', t);
  END LOOP;
  -- the owner reads only what its functions need from the core tables
  EXECUTE 'GRANT SELECT (id, user_id, deleted_at) ON bots TO slack_managed_owner';
  EXECUTE 'GRANT SELECT (id, deleting_at) ON users TO slack_managed_owner';
  EXECUTE 'GRANT EXECUTE ON FUNCTION slack_managed_request_intent(uuid, uuid, text, text, text, text, text, text, integer, text, text, uuid), slack_managed_approve(uuid, text, integer) TO slack_managed_admin';
  EXECUTE 'GRANT EXECUTE ON FUNCTION slack_managed_begin(uuid), slack_managed_finish(uuid, text, integer, text, text, text, jsonb), slack_managed_reconcile(uuid, text, text, jsonb), slack_managed_release_slot(uuid) TO slack_managed_manager';
  EXECUTE 'GRANT SELECT ON slack_managed_children, slack_managed_intents, slack_managed_approvals TO slack_managed_admin';
  EXECUTE 'GRANT SELECT ON slack_managed_children, slack_managed_intents, slack_managed_approvals, slack_managed_consumptions, slack_managed_executions, slack_managed_slots, slack_managed_settings, slack_managed_transitions TO slack_managed_manager';
  EXECUTE 'GRANT SELECT ON slack_managed_routes TO slack_managed_receiver, slack_managed_sender, slack_managed_runtime';
END
$grant$;
