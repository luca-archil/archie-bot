-- 0085 marked each bot with a run since 0071 as one that may have read its owner's mail (mail_unknown), as nothing in the database said which versions had served
-- before reads of mail were kept (had_mail, 0076, and with shared folders by #338). For one database that is known from the record of its releases, and only there the mark
-- goes, once:
--   release 20, main ba29b56c: can't read Gmail (that came with #331). Up to 0059.
--   release 21, main 192ea395, live about 00:03Z on 2026-12-31: reads Gmail, and keeps that before it does (#334, #338). 0060 to 0077, before it served.
--   release 22, main a59319ce, about 18:12Z that day: keeps it. 0078.   release 23, main 015fe49f, about 02:42Z the day after: keeps it. 0079 to 0082.
-- It is known by when it got each of those migrations: between the question for that release and its result. Everywhere else the mark stays.
-- What is known stays too: Gmail on for a bot, a run that had mail, a folder or a hand-off that ties it to such a bot (knowsMailSql in
-- packages/connectors/src/relay/grants.js).
UPDATE bots SET mail_unknown = false WHERE mail_unknown AND (SELECT count(*) = 82 AND bool_and(CASE
    WHEN version <= '0059' THEN applied_at < '2026-12-30 23:30Z'
    WHEN version <= '0077' THEN applied_at BETWEEN '2026-12-30 23:30Z' AND '2026-12-31 00:10Z'
    WHEN version = '0078' THEN applied_at BETWEEN '2026-12-31 15:00Z' AND '2026-12-31 18:20Z'
    ELSE applied_at BETWEEN '2027-01-01 02:05Z' AND '2027-01-01 02:50Z' END)
  FROM schema_migrations WHERE version <= '0082');
