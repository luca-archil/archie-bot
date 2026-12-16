ALTER TABLE users
  ADD COLUMN limited_until timestamptz,
  ADD COLUMN quota_epoch integer NOT NULL DEFAULT 0,
  ADD COLUMN limit_noticed_at timestamptz,
  ADD COLUMN limit_notice_pending boolean NOT NULL DEFAULT false,
  ADD COLUMN limit_reset_known boolean NOT NULL DEFAULT false,
  ADD COLUMN background_resume_after timestamptz,
  ADD COLUMN login_expired_at timestamptz,
  ADD COLUMN login_noticed_at timestamptz,
  ADD COLUMN login_notice_retry_at timestamptz,
  ADD COLUMN claude_recheck_after_login boolean NOT NULL DEFAULT false,
  ADD COLUMN deleting_at timestamptz,
  ADD COLUMN tools_revocation_attempted_at timestamptz;

ALTER TABLE runs ADD COLUMN quota_hold_epoch integer;

ALTER TABLE chores DROP CONSTRAINT chores_kind_check;
ALTER TABLE chores ADD CONSTRAINT chores_kind_check CHECK (kind IN ('new_bot', 'delete_bot', 'delete_user'));

ALTER TABLE connect_links ADD COLUMN account_settings boolean NOT NULL DEFAULT false;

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

-- Called from the run's terminal save. The worker locks the owner before
-- closing the run, so the next dispatch can see the result immediately.
CREATE FUNCTION save_claude_outcome(
  owner_id uuid, run_started timestamptz, observed_at timestamptz, expired boolean,
  quota_until timestamptz, quota_known boolean, succeeded boolean
) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF expired THEN
    UPDATE users SET claude_signed_in = false, login_expired_at = coalesce(login_expired_at, observed_at)
      WHERE id = owner_id AND deleting_at IS NULL
        AND (claude_checked_at IS NULL OR claude_checked_at <= run_started);
  ELSIF quota_until IS NOT NULL THEN
    UPDATE users SET limited_until = greatest(limited_until, quota_until),
      limit_notice_pending = limit_notice_pending OR
        (limit_noticed_at IS NULL OR (quota_known AND limited_until <= observed_at)),
      limit_reset_known = CASE WHEN limited_until IS NULL OR limited_until <= quota_until THEN quota_known ELSE limit_reset_known END,
      background_resume_after = greatest(background_resume_after, quota_until)
      WHERE id = owner_id AND deleting_at IS NULL
        AND (claude_checked_at IS NULL OR claude_checked_at <= run_started)
        AND (limited_until IS NULL OR limited_until <= observed_at OR quota_known);
  ELSIF succeeded THEN
    UPDATE users SET limit_noticed_at = NULL
      WHERE id = owner_id AND deleting_at IS NULL AND run_started >= limited_until AND NOT limit_notice_pending
        AND (claude_checked_at IS NULL OR claude_checked_at <= run_started);
  END IF;
END;
$$;
