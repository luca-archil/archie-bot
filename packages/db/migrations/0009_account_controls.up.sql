ALTER TABLE users
  ADD COLUMN limited_until timestamptz,
  ADD COLUMN limit_noticed_at timestamptz,
  ADD COLUMN background_resume_after timestamptz,
  ADD COLUMN login_expired_at timestamptz,
  ADD COLUMN login_noticed_at timestamptz,
  ADD COLUMN deleting_at timestamptz,
  ADD COLUMN tools_revocation_attempted_at timestamptz;

ALTER TABLE chores DROP CONSTRAINT chores_kind_check;
ALTER TABLE chores ADD CONSTRAINT chores_kind_check CHECK (kind IN ('new_bot', 'delete_bot', 'delete_user'));

ALTER TABLE surface_events ADD COLUMN user_id uuid REFERENCES users (id) ON DELETE CASCADE;
CREATE INDEX surface_events_user_id_idx ON surface_events (user_id) WHERE user_id IS NOT NULL;

-- Acquire the account row first. Later statements in this function see work
-- that committed while confirmation was waiting for that row.
CREATE FUNCTION begin_account_deletion(owner_id uuid) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE recipient identities%ROWTYPE;
BEGIN
  SELECT * INTO recipient FROM identities WHERE user_id = owner_id ORDER BY created_at, id LIMIT 1;
  IF NOT FOUND THEN RETURN false; END IF;

  UPDATE users SET deleting_at = now() WHERE id = owner_id AND deleting_at IS NULL;
  IF NOT FOUND THEN
    RETURN EXISTS (SELECT 1 FROM users WHERE id = owner_id AND deleting_at IS NOT NULL);
  END IF;

  UPDATE triggers SET enabled = false, watch_claim = NULL
    FROM bots b WHERE b.user_id = owner_id AND triggers.bot_id = b.id;
  UPDATE runs SET status = 'cancelled', error = 'account deleting', finished_at = now(), claim_id = NULL, lease_until = NULL
    WHERE user_id = owner_id AND status IN ('queued', 'running');
  UPDATE chores SET status = 'failed' WHERE user_id = owner_id AND status = 'queued';
  DELETE FROM web_sessions WHERE user_id = owner_id;
  DELETE FROM connect_links l USING identities i
    WHERE i.user_id = owner_id AND (i.surface, i.workspace_id, i.external_user_id) = (l.surface, l.workspace_id, l.external_user_id);
  INSERT INTO chores (user_id, kind, args, tell)
    VALUES (owner_id, 'delete_user', '{}', jsonb_build_object(
      'surface', recipient.surface, 'workspaceId', recipient.workspace_id, 'externalUserId', recipient.external_user_id));
  RETURN true;
END;
$$;
