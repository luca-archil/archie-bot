-- Dropping what the owner holds needs the owner role for the moment; it is given back after, unless it was held already.
DO $lend$
DECLARE v_super boolean; v_member boolean;
BEGIN
  SELECT rolsuper INTO v_super FROM pg_roles WHERE rolname = current_user;
  v_member := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'slack_managed_owner') AND pg_has_role(current_user, 'slack_managed_owner', 'MEMBER');
  IF NOT v_super AND NOT v_member AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'slack_managed_owner') THEN
    EXECUTE format('GRANT slack_managed_owner TO %I', current_user);
  END IF;
  PERFORM set_config('archie.slack_lent', CASE WHEN NOT v_super AND NOT v_member AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'slack_managed_owner') THEN 'yes' ELSE 'no' END, true);
END
$lend$;
DROP FUNCTION slack_managed_consume_state(text);
DROP FUNCTION slack_managed_issue_state(uuid, text, integer);
DROP FUNCTION slack_managed_begin_at(uuid, text, integer, text);
DROP FUNCTION slack_managed_retiring(uuid);
DROP TABLE slack_managed_install_links;
DROP TABLE slack_managed_oauth_states;
DO $give$
BEGIN
  IF current_setting('archie.slack_lent', true) = 'yes' AND pg_has_role(current_user, 'slack_managed_owner', 'MEMBER') THEN
    EXECUTE format('REVOKE slack_managed_owner FROM %I', current_user);
  END IF;
END
$give$;
