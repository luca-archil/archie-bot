-- Which bots had the mark isn't kept, so it goes by the rule of 0085 again: also on those with a run since. That asks in fewer places, never in more.
UPDATE bots b SET mail_unknown = true WHERE EXISTS (SELECT 1 FROM runs r, schema_migrations gmail WHERE r.bot_id = b.id AND gmail.version = '0071'
  AND (r.finished_at IS NULL OR r.finished_at >= gmail.applied_at));
