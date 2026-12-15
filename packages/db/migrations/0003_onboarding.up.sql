-- Step 5 (feat/onboarding): signing in to archie web and to Claude.
-- Random values that let someone in (links, OAuth states, sessions) are stored only as SHA-256 hashes.
-- Nothing here holds what is typed into the sign-in terminal, a Claude login or an API key.

-- A one-time link sent in a DM. It works only for the Slack or Discord account it was made for.
CREATE TABLE connect_links (
  token_hash        text PRIMARY KEY,
  surface           text NOT NULL CHECK (surface IN ('slack', 'discord')),
  workspace_id      text NOT NULL DEFAULT '',
  external_user_id  text NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  expires_at        timestamptz NOT NULL,
  used_at           timestamptz
);
CREATE INDEX connect_links_expires_idx ON connect_links (expires_at);

CREATE TABLE oauth_states (
  state_hash  text PRIMARY KEY,
  link_hash   text NOT NULL REFERENCES connect_links (token_hash) ON DELETE CASCADE,
  expires_at  timestamptz NOT NULL
);
CREATE INDEX oauth_states_link_idx ON oauth_states (link_hash);

CREATE TABLE web_sessions (
  id_hash     text PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL
);
CREATE INDEX web_sessions_user_idx ON web_sessions (user_id);

-- All that is kept about the Claude account: which way the user signed in, whether it works, and when we last looked.
ALTER TABLE users ADD COLUMN claude_auth text CHECK (claude_auth IN ('plan', 'api_key'));
ALTER TABLE users ADD COLUMN claude_signed_in boolean NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN claude_checked_at timestamptz;

-- The image the user's sandbox was made from. Archil doesn't report it, and a Claude login may only be used in a
-- sandbox from the image that passed step 4's gate. NULL: not known, so not that one.
ALTER TABLE users ADD COLUMN sandbox_image_id text;

-- A Claude sign-in or check is recorded like a run, without a bot: nothing may overlap one that isn't confirmed over.
ALTER TABLE run_launches ALTER COLUMN bot_id DROP NOT NULL;

-- Set once the bot's disk holds its AGENTS.md and is mounted. Until then, creating it again finishes the job.
ALTER TABLE bots ADD COLUMN ready_at timestamptz;
