-- The version before knows no such choice, so a bot would answer others again where its owner said it shouldn't. Not while there is one.
DO $l$
DECLARE was text := current_setting('lock_timeout');
BEGIN
  FOR i IN 1..200 LOOP
    BEGIN
      PERFORM set_config('lock_timeout', '250ms', true);
      LOCK TABLE guest_messages, join_looks, guest_reminders, bots, channel_limits IN ACCESS EXCLUSIVE MODE;
      PERFORM set_config('lock_timeout', was, true);
      RETURN;
    EXCEPTION WHEN lock_not_available OR deadlock_detected THEN PERFORM pg_sleep(0.05);
    END;
  END LOOP;
  RAISE EXCEPTION 'too busy to change these tables now: try again' USING ERRCODE = 'lock_not_available';
END
$l$;
DO $left$
BEGIN
  IF EXISTS (SELECT 1 FROM channel_limits) THEN
    RAISE EXCEPTION 'bots still do less for others in some channels (channel_limits): their owners have to end that first, or others would be answered there again';
  END IF;
END
$left$;
DROP TRIGGER limit_claim ON guest_messages;
DROP TRIGGER limit_claim ON join_looks;
DROP TRIGGER limit_claim ON guest_reminders;
DROP FUNCTION limit_claim();
CREATE OR REPLACE FUNCTION guest_grant_live(p_grant uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT EXISTS (SELECT 1 FROM relay_grants g
    JOIN guest_messages m ON m.id = g.guest_id AND m.user_id = g.user_id AND m.bot_id = g.bot_id AND m.status = 'running' AND m.claim_id = g.claim_id AND m.lease_until > now()
    JOIN bots b ON b.id = g.bot_id AND b.user_id = g.user_id AND b.deleted_at IS NULL AND b.guest_tools_rev = g.guest_tools_rev
    JOIN connections c ON c.id = g.connection_id AND c.user_id = g.user_id
    WHERE g.id = p_grant AND ((c.host = 'mcp.linear.app' AND 'linear' = ANY (b.guest_tools)))
      AND CASE WHEN m.reply_to->>'via' LIKE 'slack:%' THEN EXISTS (SELECT 1 FROM bot_slack_apps a WHERE a.bot_id = m.bot_id AND a.user_id = m.user_id AND a.version = m.gen AND a.status = 'ok' AND a.channels AND a.guests AND a.guests_rev = m.guests_rev)
        ELSE EXISTS (SELECT 1 FROM bot_discord_apps a WHERE a.bot_id = m.bot_id AND a.user_id = m.user_id AND a.version = m.gen AND a.status = 'ok' AND a.guests AND a.guests_rev = m.guests_rev) END);
$f$;
DO $grants$
DECLARE
  s text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.guest_grant_live(uuid) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.guest_grant_live(uuid) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.guest_grant_live(uuid) TO %I', s, 'archie_web');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.guest_grant_live(uuid) TO %I', s, 'archie_worker');
END
$grants$;
CREATE OR REPLACE FUNCTION quiet_message() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $f$
DECLARE quiet boolean;
BEGIN
  EXECUTE format('SELECT %I.quiet_there($1)', TG_TABLE_SCHEMA) INTO quiet USING NEW.reply_to;
  IF quiet THEN
    NEW.status := 'dropped';
    IF TG_TABLE_NAME = 'guest_messages' THEN NEW.text := '-'; END IF; -- it can't be empty
  END IF;
  RETURN NEW;
END
$f$;
CREATE OR REPLACE FUNCTION quiet_forget() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
  DELETE FROM quiet_channels WHERE bot_id = NEW.id;
  DELETE FROM quiet_new WHERE bot_id = NEW.id;
  RETURN NULL;
END
$f$;
DO $grants$
DECLARE
  s text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.quiet_forget() SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.quiet_forget() FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
END
$grants$;
DROP FUNCTION only_there(jsonb);
DROP TABLE channel_limits;
