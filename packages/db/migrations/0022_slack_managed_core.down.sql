-- The roles are cluster-wide and may serve other schemas, so they are left in place; everything in this schema goes.
-- A login that is not a superuser needs the owner role back to drop what it handed over.
DO $lend$
BEGIN
  IF (SELECT ready FROM slack_managed_meta) AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('GRANT slack_managed_owner TO %I', current_user);
  END IF;
END
$lend$;
DROP TRIGGER slack_managed_fence_bot_del ON bots;
DROP TRIGGER slack_managed_fence_bot_soft ON bots;
DROP TRIGGER slack_managed_fence_user_del ON users;
DROP TRIGGER slack_managed_fence_user_soft ON users;
DROP VIEW slack_managed_routes;
DROP TABLE slack_managed_slots, slack_managed_consumptions, slack_managed_executions, slack_managed_approvals, slack_managed_intents,
  slack_managed_children, slack_managed_icons, slack_managed_steps, slack_managed_transitions, slack_managed_settings, slack_managed_meta;
DROP FUNCTION slack_managed_login_isolated(text);
DROP FUNCTION slack_managed_abandon(uuid);
DROP FUNCTION slack_managed_put_icon(bytea);
DROP FUNCTION slack_managed_lock_account(uuid);
DROP FUNCTION slack_managed_live(uuid, uuid);
DROP FUNCTION slack_managed_receipt_ok(jsonb);
DROP FUNCTION slack_managed_request_intent(uuid, uuid, text, text, text, text, text, text, text, text, uuid);
DROP FUNCTION slack_managed_approve(uuid, text, integer);
DROP FUNCTION slack_managed_begin(uuid);
DROP FUNCTION slack_managed_finish(uuid, text, integer, text, text, text, jsonb);
DROP FUNCTION slack_managed_reconcile(uuid, text, text, jsonb);
DROP FUNCTION slack_managed_release_slot(uuid);
DROP FUNCTION slack_managed_fence(uuid, uuid);
DROP FUNCTION slack_managed_fence_bot();
DROP FUNCTION slack_managed_fence_user();
DROP FUNCTION slack_managed_children_guard();
DROP FUNCTION slack_managed_no_change();
