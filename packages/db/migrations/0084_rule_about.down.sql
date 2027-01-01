-- Whoever is allowing a card, taking in a message or setting a reminder right now is done first, and what they made is seen below; whoever comes later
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
