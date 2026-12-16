-- Fails, changing nothing, while a sign-in or check is still on record: settle it first (any provisioner change for that user does).
ALTER TABLE run_launches ALTER COLUMN bot_id SET NOT NULL;
ALTER TABLE users DROP COLUMN sandbox_image_id;
ALTER TABLE bots DROP COLUMN ready_at;
ALTER TABLE users DROP COLUMN claude_checked_at;
ALTER TABLE users DROP COLUMN claude_signed_in;
ALTER TABLE users DROP COLUMN claude_auth;
DROP TABLE web_sessions;
DROP TABLE oauth_states;
DROP TABLE connect_links;
