DO $lend$
BEGIN
  IF (SELECT ready FROM slack_managed_meta) AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('GRANT slack_managed_owner TO %I', current_user);
  END IF;
END
$lend$;
DROP FUNCTION slack_managed_consume_state(text);
DROP FUNCTION slack_managed_issue_state(uuid, text, integer);
DROP TABLE slack_managed_oauth_states;
