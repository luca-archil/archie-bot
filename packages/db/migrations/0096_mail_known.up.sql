-- 0085 marked each bot with a run since 0071 as one that may have read its owner's mail (mail_unknown), as nothing in the database said which version had served
-- before reads of mail were kept (had_mail, 0076, and with shared folders by 0077). Where 0071 to 0077 came in with one update, no version served in between: the one
-- before couldn't read mail, and the one after kept it. So there the mark goes, once. What is known stays: Gmail on for a bot, a run that had mail, a folder or a
-- hand-off that ties it to such a bot (knowsMailSql in packages/connectors/src/relay/grants.js). Each migration has the time of its own transaction, so one update is seen by
-- how close they are. Anywhere else the mark stays.
UPDATE bots SET mail_unknown = false WHERE mail_unknown
  AND (SELECT count(*) = 7 AND max(applied_at) - min(applied_at) < interval '10 minutes' FROM schema_migrations WHERE version BETWEEN '0071' AND '0077');
