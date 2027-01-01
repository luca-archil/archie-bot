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
