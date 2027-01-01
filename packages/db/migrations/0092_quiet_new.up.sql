-- Silent in new channels: where a bot is set to that for a service, it is silent in every channel of that service its owner didn't know of then or hasn't let it into since.
-- Neither service tells for sure that a bot was added somewhere, so what counts is the list of channels it may be heard in: one that isn't there is silent from the first message.
-- known: those channels, by id, of a thread the channel it is in. A row in quiet_channels still counts for one of them. Without a row here nothing changes.
CREATE TABLE quiet_new (
  bot_id     uuid NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  surface    text NOT NULL CHECK (surface IN ('slack', 'discord')),
  known      text[] NOT NULL CHECK (cardinality(known) <= 10000 AND array_position(known, NULL) IS NULL),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (bot_id, surface)
);

-- As in 0090, and where it is silent in new channels. A direct message is never a channel: Slack's begin with D, and in Discord's the thread is the channel itself.
CREATE OR REPLACE FUNCTION quiet_there(p_to jsonb) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT EXISTS (SELECT 1 FROM quiet_channels q WHERE q.channel_id = p_to->>'channelId' AND q.surface = p_to->>'surface' AND q.bot_id::text = p_to->>'botId')
    OR EXISTS (SELECT 1 FROM quiet_new n WHERE n.bot_id::text = p_to->>'botId' AND n.surface = p_to->>'surface' AND p_to->>'channelId' IS NOT NULL
      AND NOT coalesce(p_to->'private' = 'true'::jsonb, false)
      AND NOT CASE n.surface WHEN 'slack' THEN p_to->>'channelId' LIKE 'D%' ELSE coalesce(p_to->>'channelId' = p_to->>'threadId', false) END
      AND NOT p_to->>'channelId' = ANY (n.known));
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
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I.quiet_new TO archie_web', current_schema());
END
$grants$;
