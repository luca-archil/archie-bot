-- Preserve failed-closed behavior for accounts whose deletion has begun.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM users WHERE deleting_at IS NOT NULL) THEN
    RAISE EXCEPTION 'finish account deletions before rolling back account controls';
  END IF;
END $$;

DROP FUNCTION begin_account_deletion(uuid);
ALTER TABLE surface_events DROP COLUMN user_id;
DELETE FROM chores WHERE kind = 'delete_user';
ALTER TABLE chores DROP CONSTRAINT chores_kind_check;
ALTER TABLE chores ADD CONSTRAINT chores_kind_check CHECK (kind IN ('new_bot', 'delete_bot'));

ALTER TABLE users
  DROP COLUMN tools_revocation_attempted_at,
  DROP COLUMN deleting_at,
  DROP COLUMN login_expired_at,
  DROP COLUMN login_noticed_at,
  DROP COLUMN background_resume_after,
  DROP COLUMN limit_noticed_at,
  DROP COLUMN limited_until;
