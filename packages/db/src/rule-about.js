// A rule that also goes by what a message is about, which Claude judges (apps/worker/src/rule-about.js). The worker asks before it does anything.

/** Migration 0084. */
export const ruleAboutSql = () => `-- What a rule's messages have to be about is a short text, or isn't there.
ALTER TABLE triggers ADD CONSTRAINT triggers_about_check CHECK (kind <> 'rule' OR NOT spec ? 'about' OR (jsonb_typeof(spec->'about') = 'string' AND length(spec->>'about') BETWEEN 1 AND 200));
`;

/** Undoing it: those rules go, as an older worker would do what they say for every message, without asking. */
export const ruleAboutUndoSql = () => `UPDATE runs SET status = 'cancelled', finished_at = now(), claim_id = NULL, lease_until = NULL
  WHERE trigger_kind = 'rule' AND event->'spec' ? 'about' AND status IN ('queued', 'running');
DELETE FROM triggers WHERE kind = 'rule' AND spec ? 'about';
ALTER TABLE triggers DROP CONSTRAINT triggers_about_check;
`;
