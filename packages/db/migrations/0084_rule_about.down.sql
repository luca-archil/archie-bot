UPDATE runs SET status = 'cancelled', finished_at = now(), claim_id = NULL, lease_until = NULL
  WHERE trigger_kind = 'rule' AND event->'spec' ? 'about' AND status IN ('queued', 'running');
DELETE FROM triggers WHERE kind = 'rule' AND spec ? 'about';
ALTER TABLE triggers DROP CONSTRAINT triggers_about_check;
