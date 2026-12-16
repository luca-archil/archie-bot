ALTER TABLE users
  ADD COLUMN limited_until timestamptz,
  ADD COLUMN limit_noticed_at timestamptz,
  ADD COLUMN background_resume_after timestamptz,
  ADD COLUMN login_expired_at timestamptz,
  ADD COLUMN deleting_at timestamptz,
  ADD COLUMN tools_revocation_attempted_at timestamptz;

ALTER TABLE chores DROP CONSTRAINT chores_kind_check;
ALTER TABLE chores ADD CONSTRAINT chores_kind_check CHECK (kind IN ('new_bot', 'delete_bot', 'delete_user'));

ALTER TABLE surface_events ADD COLUMN user_id uuid REFERENCES users (id) ON DELETE CASCADE;
CREATE INDEX surface_events_user_id_idx ON surface_events (user_id) WHERE user_id IS NOT NULL;
