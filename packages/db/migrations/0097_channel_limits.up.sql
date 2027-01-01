-- So that making the triggers below waits for nobody while it keeps others waiting.
DO $l$
DECLARE was text := current_setting('lock_timeout');
BEGIN
  FOR i IN 1..200 LOOP
    BEGIN
      PERFORM set_config('lock_timeout', '250ms', true);
      LOCK TABLE guest_messages, join_looks, guest_reminders, bots IN SHARE ROW EXCLUSIVE MODE;
      PERFORM set_config('lock_timeout', was, true);
      RETURN;
    EXCEPTION WHEN lock_not_available OR deadlock_detected THEN PERFORM pg_sleep(0.05);
    END;
  END LOOP;
  RAISE EXCEPTION 'too busy to change these tables now: try again' USING ERRCODE = 'lock_not_available';
END
$l$;

-- Channels where a bot with its own app does less for other people than its owner lets it elsewhere. It only ever takes away: nobody is answered by a row here who wouldn't be without it.
-- only_for: mentions: it doesn't join in there unasked. owner: nor does it answer anybody but its owner. Silent, for its owner too, is quiet_channels (0090).
-- channel_id: of a thread, the channel it is in, and never a direct message. name: as the owner saw it, for the page. Without rows nothing changes.
CREATE TABLE channel_limits (
  channel_id text NOT NULL CHECK (length(channel_id) BETWEEN 1 AND 40),
  surface    text NOT NULL CHECK (surface IN ('slack', 'discord')),
  bot_id     uuid NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  only_for   text NOT NULL CHECK (only_for IN ('mentions', 'owner')),
  name       text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (channel_id, surface, bot_id)
);
CREATE INDEX channel_limits_bot_idx ON channel_limits (bot_id);

-- p_to: a place to answer, as in quiet_there. null: as everywhere.
CREATE FUNCTION only_there(p_to jsonb) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT l.only_for FROM channel_limits l WHERE l.channel_id = p_to->>'channelId' AND l.surface = p_to->>'surface' AND l.bot_id::text = p_to->>'botId';
$f$;

-- As in 0039, and only where others are still answered: what an answer that is being written may use ends with the owner's choice, before its worker has noticed it.
CREATE OR REPLACE FUNCTION guest_grant_live(p_grant uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT EXISTS (SELECT 1 FROM relay_grants g
    JOIN guest_messages m ON m.id = g.guest_id AND m.user_id = g.user_id AND m.bot_id = g.bot_id AND m.status = 'running' AND m.claim_id = g.claim_id AND m.lease_until > now()
    JOIN bots b ON b.id = g.bot_id AND b.user_id = g.user_id AND b.deleted_at IS NULL AND b.guest_tools_rev = g.guest_tools_rev
    JOIN connections c ON c.id = g.connection_id AND c.user_id = g.user_id
    WHERE g.id = p_grant AND only_there(m.reply_to) IS DISTINCT FROM 'owner' AND NOT quiet_there(m.reply_to) AND ((c.host = 'mcp.linear.app' AND 'linear' = ANY (b.guest_tools)))
      AND CASE WHEN m.reply_to->>'via' LIKE 'slack:%' THEN EXISTS (SELECT 1 FROM bot_slack_apps a WHERE a.bot_id = m.bot_id AND a.user_id = m.user_id AND a.version = m.gen AND a.status = 'ok' AND a.channels AND a.guests AND a.guests_rev = m.guests_rev)
        ELSE EXISTS (SELECT 1 FROM bot_discord_apps a WHERE a.bot_id = m.bot_id AND a.user_id = m.user_id AND a.version = m.gen AND a.status = 'ok' AND a.guests AND a.guests_rev = m.guests_rev) END);
$f$;

-- As in 0090. And what somebody else says where only its owner is answered, or a look at the talk where it doesn't join in, is never taken in: so none of it is kept, and it
-- doesn't count for what others may ask elsewhere. Here, as every gateway comes by, also one from before this.
CREATE OR REPLACE FUNCTION quiet_message() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $f$
DECLARE quiet boolean; only_for text;
BEGIN
  EXECUTE format('SELECT %I.only_there($1)', TG_TABLE_SCHEMA) INTO only_for USING NEW.reply_to;
  IF only_for = 'owner' OR (only_for IS NOT NULL AND TG_TABLE_NAME = 'join_looks') THEN RETURN NULL; END IF;
  EXECUTE format('SELECT %I.quiet_there($1)', TG_TABLE_SCHEMA) INTO quiet USING NEW.reply_to;
  IF quiet THEN
    NEW.status := 'dropped';
    IF TG_TABLE_NAME = 'guest_messages' THEN NEW.text := '-'; END IF; -- it can't be empty
  END IF;
  RETURN NEW;
END
$f$;

-- What was taken in before the owner chose that is over when a worker takes it, and somebody's reminder isn't taken or sent: the worker of this version asks for itself, one from before
-- this doesn't know how. Without a claim nothing can be said. A reminder keeps its lease, so that such a worker goes on with the next one.
CREATE FUNCTION limit_claim() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $f$
DECLARE only_for text;
BEGIN
  EXECUTE format('SELECT %I.only_there($1)', TG_TABLE_SCHEMA) INTO only_for USING NEW.reply_to;
  IF only_for IS NULL OR (only_for <> 'owner' AND TG_TABLE_NAME <> 'join_looks') THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME = 'guest_reminders' THEN
    IF NEW.sent THEN RETURN NULL; END IF;
  ELSE
    NEW.status := 'dropped';
    NEW.lease_until := NULL;
    IF TG_TABLE_NAME = 'guest_messages' THEN NEW.text := '-'; END IF;
  END IF;
  NEW.claim_id := NULL;
  RETURN NEW;
END
$f$;
CREATE TRIGGER limit_claim BEFORE UPDATE ON guest_messages FOR EACH ROW WHEN (OLD.status = 'queued' AND NEW.status = 'running') EXECUTE FUNCTION limit_claim();
CREATE TRIGGER limit_claim BEFORE UPDATE ON join_looks FOR EACH ROW WHEN (OLD.status = 'queued' AND NEW.status = 'running') EXECUTE FUNCTION limit_claim();
CREATE TRIGGER limit_claim BEFORE UPDATE ON guest_reminders FOR EACH ROW WHEN (NEW.claim_id IS NOT NULL AND (NEW.claim_id IS DISTINCT FROM OLD.claim_id OR (NEW.sent AND NOT OLD.sent))) EXECUTE FUNCTION limit_claim();

CREATE OR REPLACE FUNCTION quiet_forget() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
  DELETE FROM quiet_channels WHERE bot_id = NEW.id;
  DELETE FROM quiet_new WHERE bot_id = NEW.id;
  DELETE FROM channel_limits WHERE bot_id = NEW.id;
  RETURN NULL;
END
$f$;
DO $grants$
DECLARE
  s text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.only_there(jsonb) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.only_there(jsonb) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.only_there(jsonb) TO %I', s, 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.quiet_forget() SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.quiet_forget() FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
END
$grants$;
DO $grants$
BEGIN
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I.channel_limits TO archie_web', current_schema());
END
$grants$;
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
