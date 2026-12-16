-- These columns are the only record of which Archil sandbox and home disk belong to a user; dropping them would
-- orphan both, and 0002's up migration can't bring the ids back. So this refuses while any are recorded.
-- First delete the users' resources (provisioner.deleteUser), or export
--   SELECT id, home_disk_id, sandbox_id FROM users WHERE home_disk_id IS NOT NULL OR sandbox_id IS NOT NULL;
-- and then set both columns to NULL. Open run_launches must be settled first (any provisioner change for that user does it).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM users WHERE home_disk_id IS NOT NULL OR sandbox_id IS NOT NULL)
     OR EXISTS (SELECT 1 FROM run_launches) THEN
    RAISE EXCEPTION 'users still have recorded Archil resources; delete or export them first (see 0002_provision.down.sql)';
  END IF;
END $$;
DROP TABLE run_launches;
ALTER TABLE users DROP COLUMN IF EXISTS sandbox_id;
ALTER TABLE users DROP COLUMN IF EXISTS home_disk_id;
