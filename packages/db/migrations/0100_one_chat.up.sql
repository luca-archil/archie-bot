-- The owner's private chat with a bot is one Claude Code session, whatever service it is on. Its row in threads is the one the page's chat has
-- had all along, so that every way of forgetting empties it. The worker makes it when the first message comes from somewhere else.
-- mail: what this session has in it may come from the owner's mail. Once Gmail is off for the bot, such a session isn't gone on with.
ALTER TABLE threads ADD COLUMN mail boolean NOT NULL DEFAULT false;

DO $grants$
BEGIN
  EXECUTE format('GRANT INSERT ON %I.threads TO archie_worker', current_schema());
END
$grants$;
