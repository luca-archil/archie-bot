-- A bot's own Discord app: its owner made the app in the Discord developer portal and pasted its bot token. The token is in
-- the vault under secret_ref (also on record in connection_secrets, so deleting the account finds it), never here.
-- version goes up with each new token; the gateway looks at it to start, restart or stop that bot's connection.
-- synced_name and synced_avatar: what the app's own profile was last set to (the bot's display name, and its avatar_id),
-- so it is only changed when the persona changed. sync_note: why it could not be, shown on the bot's page.
-- told: the owner was told once that the token stopped working.
CREATE TABLE bot_discord_apps (
  bot_id        uuid PRIMARY KEY REFERENCES bots (id) ON DELETE CASCADE,
  user_id       uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  app_id        text NOT NULL UNIQUE CHECK (app_id ~ '^[0-9]{1,20}$'),
  bot_user_id   text NOT NULL CHECK (bot_user_id ~ '^[0-9]{1,20}$'),
  app_name      text NOT NULL CHECK (char_length(app_name) BETWEEN 1 AND 100),
  secret_ref    text NOT NULL,
  is_public     boolean NOT NULL DEFAULT false,
  status        text NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'broken')),
  version       integer NOT NULL DEFAULT 1,
  synced_name   text,
  synced_avatar text,
  sync_note     text CHECK (sync_note IN ('name_rate_limited', 'failed')),
  told          boolean NOT NULL DEFAULT false,
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX bot_discord_apps_bot_user_key ON bot_discord_apps (bot_user_id);
CREATE INDEX bot_discord_apps_user_idx ON bot_discord_apps (user_id);
