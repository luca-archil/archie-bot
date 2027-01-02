-- The owner's private chat with a bot is one Claude Code session, whatever service it is on. Its row in threads is the one the page's chat has
-- had all along, so that every way of forgetting empties it. The worker makes it when the first message comes from somewhere else.
-- mail: what this session has in it may come from the owner's mail. Once Gmail is off for the bot, such a session isn't gone on with.
ALTER TABLE threads ADD COLUMN mail boolean NOT NULL DEFAULT false;
-- Of the ones there are it isn't known, so each counts that could have some.
UPDATE threads t SET mail = true WHERE t.session_id IS NOT NULL AND (EXISTS (SELECT 1 FROM bots b WHERE b.id = t.bot_id AND b.mail_unknown)
  OR EXISTS (SELECT 1 FROM runs r WHERE r.bot_id = t.bot_id AND r.had_mail));

-- chat_seen: the session of the private chat has this exchange just as it was said, and was given what was kept up to this id before it. Whatever else
-- came after that is given along with the next message: also what was said unasked while this was being answered.
ALTER TABLE talk ADD COLUMN chat_seen bigint;

DO $grants$
BEGIN
  EXECUTE format('GRANT INSERT ON %I.threads TO archie_worker', current_schema());
END
$grants$;
