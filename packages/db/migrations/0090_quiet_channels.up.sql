-- The channels a bot with its own app is silent in, by its owner's word: nothing said there reaches it, and nothing of it is sent there. A row is a channel, never a direct message.
-- channel_id: of a thread, the channel it is in. name: as the owner saw it, for the page. Without rows nothing changes.
CREATE TABLE quiet_channels (
  channel_id text NOT NULL CHECK (length(channel_id) BETWEEN 1 AND 40),
  surface    text NOT NULL CHECK (surface IN ('slack', 'discord')),
  bot_id     uuid NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  name       text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (channel_id, surface, bot_id)
);
CREATE INDEX quiet_channels_bot_idx ON quiet_channels (bot_id);

-- p_to: a place to answer, as in runs.reply_to. Is the bot whose app that is silent there?
CREATE FUNCTION quiet_there(p_to jsonb) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT EXISTS (SELECT 1 FROM quiet_channels q WHERE q.channel_id = p_to->>'channelId' AND q.surface = p_to->>'surface' AND q.bot_id::text = p_to->>'botId');
$f$;

-- What is let in all the same, in the moment the channel became silent or by a gateway from before this, is over before anybody looks at it, and its words aren't kept. Not refused:
-- that gateway would say there that a lot is waiting.
CREATE FUNCTION quiet_run() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $f$
DECLARE quiet boolean;
BEGIN
  EXECUTE format('SELECT %I.quiet_there($1)', TG_TABLE_SCHEMA) INTO quiet
    USING coalesce(NEW.reply_to, NEW.event->'news'->'to', NEW.event->'news'->'passing'->'to', NEW.event->'news'->'unjudged'->'to');
  IF quiet THEN
    NEW.status := 'cancelled';
    NEW.finished_at := now();
    NEW.event := NEW.event - ARRAY['text', 'files', 'news'];
  END IF;
  RETURN NEW;
END
$f$;
CREATE FUNCTION quiet_message() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $f$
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

-- A deleted bot's row stays, so the cascade never comes: the names of channels go the moment it is deleted, on the page or in chat. The worker, which deletes in chat, has no right to them itself.
CREATE FUNCTION quiet_forget() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
  DELETE FROM quiet_channels WHERE bot_id = NEW.id;
  RETURN NULL;
END
$f$;
REVOKE ALL ON FUNCTION quiet_run(), quiet_message() FROM PUBLIC;
-- All the locks or none, as in 0089.
DO $l$
DECLARE was text := current_setting('lock_timeout');
BEGIN
  FOR i IN 1..200 LOOP
    BEGIN
      PERFORM set_config('lock_timeout', '250ms', true);
      LOCK TABLE bots, runs, guest_messages, join_looks IN SHARE ROW EXCLUSIVE MODE;
      PERFORM set_config('lock_timeout', was, true);
      RETURN;
    EXCEPTION WHEN lock_not_available OR deadlock_detected THEN PERFORM pg_sleep(0.05);
    END;
  END LOOP;
  RAISE EXCEPTION 'too busy to change these tables now: try again' USING ERRCODE = 'lock_not_available';
END
$l$;
CREATE TRIGGER quiet_forget AFTER UPDATE OF deleted_at ON bots FOR EACH ROW WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL) EXECUTE FUNCTION quiet_forget();
CREATE TRIGGER quiet_run BEFORE INSERT ON runs FOR EACH ROW WHEN (NEW.status = 'queued' AND (NEW.reply_to IS NOT NULL OR NEW.trigger_kind IN ('rule', 'hook'))) EXECUTE FUNCTION quiet_run();
CREATE TRIGGER quiet_message BEFORE INSERT ON guest_messages FOR EACH ROW WHEN (NEW.status = 'queued') EXECUTE FUNCTION quiet_message();
CREATE TRIGGER quiet_message BEFORE INSERT ON join_looks FOR EACH ROW WHEN (NEW.status = 'queued') EXECUTE FUNCTION quiet_message();
DO $grants$
DECLARE
  s text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.quiet_there(jsonb) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.quiet_there(jsonb) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.quiet_there(jsonb) TO %I', s, 'archie_gateway');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.quiet_there(jsonb) TO %I', s, 'archie_web');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.quiet_there(jsonb) TO %I', s, 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.quiet_forget() SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.quiet_forget() FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
END
$grants$;
DO $grants$
BEGIN
  EXECUTE format('GRANT SELECT, INSERT, DELETE ON %I.quiet_channels TO archie_web', current_schema());
END
$grants$;
