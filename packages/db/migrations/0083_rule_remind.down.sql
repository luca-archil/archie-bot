UPDATE runs SET status = 'cancelled', finished_at = now(), claim_id = NULL, lease_until = NULL
  WHERE trigger_kind = 'rule' AND event->'spec'->>'do' = 'remind' AND status IN ('queued', 'running');
DELETE FROM triggers WHERE kind = 'rule' AND spec->>'do' = 'remind';
DROP FUNCTION rule_remind(uuid, uuid, text);
