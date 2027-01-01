-- What archie tells in fixed words (packages/triggers/src/plain-news.js): what was new on a page is in the run's news, and gone once the run is over, as what was
-- found in a tool is. And a picker from before these gets no claim on them: it would tell of a page that can't be read, or a tool that is gone, through Claude. What it does
-- then comes to nothing, and the time goes on, so that they don't keep it from the others. All the locks or none, as in 0086.
DO $l$
DECLARE was text := current_setting('lock_timeout');
BEGIN
  FOR i IN 1..200 LOOP
    BEGIN
      PERFORM set_config('lock_timeout', '250ms', true);
      LOCK TABLE triggers, runs IN ACCESS EXCLUSIVE MODE;
      PERFORM set_config('lock_timeout', was, true);
      RETURN;
    EXCEPTION WHEN lock_not_available OR deadlock_detected THEN PERFORM pg_sleep(0.05);
    END;
  END LOOP;
  RAISE EXCEPTION 'too busy to change these tables now: try again' USING ERRCODE = 'lock_not_available';
END
$l$;
DROP TRIGGER event_news_over ON runs;
CREATE TRIGGER event_news_over BEFORE UPDATE ON runs FOR EACH ROW WHEN (NEW.trigger_kind IN ('event', 'rule', 'hook', 'watch') AND NEW.status NOT IN ('queued', 'running')) EXECUTE FUNCTION event_news_over();
CREATE FUNCTION plain_news_claim() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $f$ BEGIN NEW.watch_claim := NULL; RETURN NEW; END $f$;
CREATE TRIGGER plain_news_claim BEFORE UPDATE ON triggers FOR EACH ROW WHEN (NEW.kind IN ('watch', 'event') AND NEW.spec->>'do' = 'message' AND NEW.watch_claim IS NOT NULL
  AND substr(NEW.watch_claim::text, 15, 1) <> '8') EXECUTE FUNCTION plain_news_claim();
