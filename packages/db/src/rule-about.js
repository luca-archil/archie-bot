// A rule that also goes by what a message is about, which Claude judges (apps/worker/src/rule-about.js). The worker asks before it does anything.
// A release can go back to the image before without undoing this, and that one knows nothing of topics. So such a rule says where it listens in words of its
// own ('mention-about', 'channel-about'), which that gateway takes for nowhere, and a run that isn't judged yet has its message where that worker doesn't find it.
import { ruleFireSql } from './rules.js';

/** Migration 0084, and after it the routine's rights and search path again (routineGrantsSql), which replacing it takes away. */
export const ruleAboutSql = () => `-- What a rule's messages have to be about is a short text, or isn't there. With one, where it listens has a name that the version before doesn't know.
ALTER TABLE triggers ADD CONSTRAINT triggers_about_check CHECK (kind <> 'rule' OR CASE WHEN spec ? 'about'
  THEN jsonb_typeof(spec->'about') = 'string' AND length(spec->>'about') BETWEEN 1 AND 200 AND coalesce(spec->>'on', '') IN ('mention-about', 'channel-about')
  ELSE coalesce(spec->>'on', '') NOT IN ('mention-about', 'channel-about') END);

-- As before, but what isn't judged yet is one step further in (packages/db/src/rules.js).
${ruleFireSql(undefined, { judged: true }).replace('CREATE FUNCTION', 'CREATE OR REPLACE FUNCTION')}
`;

/** Undoing it: those rules go, as the version before can't carry them out. */
export const ruleAboutUndoSql = () => `-- Whoever is allowing a card, taking in a message or setting a reminder right now is done first, and what they made is seen below; whoever comes later
-- finds no such rule. All three take the owner's row before anything else, so this waits there as well, before it holds what they still need.
LOCK TABLE users IN EXCLUSIVE MODE;
LOCK TABLE asked_changes, triggers IN ACCESS EXCLUSIVE MODE;
-- A card that would set one can't be allowed any more.
UPDATE asked_changes SET status = 'expired' WHERE status = 'pending' AND jsonb_path_exists(changes, '$.add[*].spec.about');
UPDATE runs SET status = 'cancelled', finished_at = now(), claim_id = NULL, lease_until = NULL
  WHERE trigger_kind = 'rule' AND event->'spec' ? 'about' AND status IN ('queued', 'running');
DELETE FROM triggers WHERE kind = 'rule' AND spec ? 'about';
ALTER TABLE triggers DROP CONSTRAINT triggers_about_check;
-- rule_fire stays as it is: it does the same for every other rule, and should one with a topic still be set by a program that isn't replaced yet, no older worker acts on it.
`;
