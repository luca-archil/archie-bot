ALTER TABLE bots DROP COLUMN ready_at;
ALTER TABLE users DROP COLUMN claude_checked_at;
ALTER TABLE users DROP COLUMN claude_signed_in;
ALTER TABLE users DROP COLUMN claude_auth;
DROP TABLE web_sessions;
DROP TABLE oauth_states;
DROP TABLE connect_links;
