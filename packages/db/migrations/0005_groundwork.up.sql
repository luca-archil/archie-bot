-- For reminders at someone's own time. An IANA name like Europe/Rome; null: not known yet, taken as UTC.
ALTER TABLE users ADD COLUMN time_zone text;

-- Where a bot posts when it runs without being asked: from now on set when it is made, as a private message to its
-- owner. The same for the bots there are.
UPDATE bots b SET home_channel = (
  SELECT jsonb_build_object('surface', i.surface, 'workspaceId', i.workspace_id, 'externalUserId', i.external_user_id)
  FROM identities i WHERE i.user_id = b.user_id ORDER BY i.created_at, i.id LIMIT 1)
WHERE b.home_channel IS NULL;
