-- May this bot hand work to its owner's other bots? Off until the owner turns it on, on their page.
ALTER TABLE bots ADD COLUMN hands_off boolean NOT NULL DEFAULT false;
-- A run that another bot handed over. handed_from: that bot's run. handed_root: the run it all began with. handed_path: the bots that had a part in it so
-- far, in order. All null for any other run. handed_stopped: the owner switched it off before the job was over; it isn't started any more.
ALTER TABLE runs ADD COLUMN handed_from uuid, ADD COLUMN handed_root uuid, ADD COLUMN handed_path uuid[],
  ADD COLUMN handed_stopped boolean NOT NULL DEFAULT false;
CREATE INDEX runs_handed_root_idx ON runs (handed_root) WHERE handed_root IS NOT NULL;

-- Queues a job for another bot of the same owner, for a run the worker holds right now. It is a run nobody asked for (no reply_to), so it takes one of the
-- p_daily such runs a day of the bot that gets it (background_run_days, as packages/triggers/src/due.js counts them), and is answered in its owner's direct messages.
-- done, or why not: lost (not this claim's run any more), stopped, off, gone, home (it has no direct messages to answer in), loop, deep, many, full.
CREATE FUNCTION bot_hand_off(p_run uuid, p_claim uuid, p_to uuid, p_event jsonb, p_daily integer) RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE r record; own record; other record; root uuid; path uuid[]; today date;
BEGIN
  -- The owner first, as deleting an account does. It also makes jobs of one start wait for each other, so that they are counted right.
  SELECT u.id, u.time_zone INTO own FROM users u WHERE u.id = (SELECT x.user_id FROM runs x WHERE x.id = p_run) AND u.deleting_at IS NULL FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN 'lost'; END IF;
  SELECT x.* INTO r FROM runs x WHERE x.id = p_run AND x.claim_id = p_claim AND x.status = 'running' AND x.lease_until > clock_timestamp() FOR SHARE;
  IF NOT FOUND THEN RETURN 'lost'; END IF;
  -- Its owner stopped it (0066). Read under that lock: a stop that comes now waits until this is over.
  IF r.stop_asked_at IS NOT NULL THEN RETURN 'stopped'; END IF;
  PERFORM 1 FROM bots b WHERE b.id = r.bot_id AND b.hands_off AND b.deleted_at IS NULL FOR SHARE;
  IF NOT FOUND THEN RETURN 'off'; END IF;
  root := coalesce(r.handed_root, r.id);
  path := coalesce(r.handed_path, '{}') || r.bot_id;
  -- Before that bot is locked: the switch locks a bot and then the jobs it handed over, so a job must not wait for the bot it came from.
  IF p_to = ANY (path) THEN RETURN 'loop'; END IF;
  SELECT b.id, b.home_channel INTO other FROM bots b WHERE b.id = p_to AND b.user_id = r.user_id AND b.deleted_at IS NULL AND b.ready_at IS NOT NULL FOR SHARE;
  IF NOT FOUND THEN RETURN 'gone'; END IF;
  IF other.home_channel->>'externalUserId' IS NULL OR other.home_channel->>'channelId' IS NOT NULL THEN RETURN 'home'; END IF;
  IF cardinality(path) > 3 THEN RETURN 'deep'; END IF;
  IF (SELECT count(*) FROM runs x WHERE x.handed_root = root) >= 5
    OR (SELECT count(*) FROM runs x WHERE x.handed_root = root AND x.handed_from = r.id) >= 2 THEN RETURN 'many'; END IF;
  today := timezone(coalesce(own.time_zone, 'UTC'), now())::date;
  INSERT INTO background_run_days AS d (bot_id, day, enqueued) VALUES (p_to, today, 1)
    ON CONFLICT (bot_id, day) DO UPDATE SET enqueued = d.enqueued + 1 WHERE d.enqueued < p_daily AND d.started < p_daily;
  IF NOT FOUND THEN RETURN 'full'; END IF;
  -- What it is given can come from a tool of the bot that hands over.
  UPDATE bots b SET had_tools = true WHERE b.id = p_to AND NOT b.had_tools
    AND EXISTS (SELECT 1 FROM bots g WHERE g.id = r.bot_id AND (g.had_tools OR EXISTS (SELECT 1 FROM bot_connections c WHERE c.bot_id = g.id)));
  INSERT INTO runs (user_id, bot_id, trigger_kind, event, handed_from, handed_root, handed_path) VALUES (r.user_id, p_to, 'task', p_event, r.id, root, path);
  -- Any of the above can have waited for somebody else. If the claim ran out meanwhile, none of it happened, the count of the day neither.
  IF r.lease_until <= clock_timestamp() THEN RAISE EXCEPTION 'the claim ran out' USING ERRCODE = 'AR063'; END IF;
  RETURN 'done';
EXCEPTION WHEN SQLSTATE 'AR063' THEN RETURN 'lost';
END
$f$;

DO $grants$
DECLARE
  s text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.bot_hand_off(uuid, uuid, uuid, jsonb, integer) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.bot_hand_off(uuid, uuid, uuid, jsonb, integer) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.bot_hand_off(uuid, uuid, uuid, jsonb, integer) TO %I', s, 'archie_worker');
END
$grants$;
