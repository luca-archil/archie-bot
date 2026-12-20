-- A bot's own Discord app: its owner made the app in the Discord developer portal and pasted its bot token. The token is in
-- its own vault (not the connector vault), under a name made from owner, bot, app and version, and never here.
-- version is the generation, taken from discord_app_generation (never reused): it changes with each new token and each unlink, and everything that talks to Discord for
-- this app (the live connection, replies, typing, reactions, the profile) first checks that its generation is still the row's
-- and the status is ok. disabled: unlinked, nothing may use it any more; the token is deleted next and then the row.
-- bot_user_id: who Discord says the token is; the live connection must say the same.
-- synced_name and synced_avatar: what the app's own profile was last set to, so it is only changed when the persona
-- changed. sync_profile: the owner agreed that archie sets the app's name and picture. sync_note: why it could not be.
-- told: the owner was told once that the token stopped working.
CREATE TABLE bot_discord_apps (
  bot_id        uuid PRIMARY KEY REFERENCES bots (id) ON DELETE CASCADE,
  user_id       uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  app_id        text NOT NULL UNIQUE CHECK (app_id ~ '^[0-9]{1,20}$'),
  bot_user_id   text NOT NULL CHECK (bot_user_id ~ '^[0-9]{1,20}$'),
  app_name      text NOT NULL CHECK (char_length(app_name) BETWEEN 1 AND 100),
  is_public     boolean NOT NULL DEFAULT false,
  status        text NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'broken', 'disabled')),
  version       integer NOT NULL,
  sync_profile  boolean NOT NULL DEFAULT false,
  synced_name   text,
  synced_avatar text,
  sync_note     text CHECK (sync_note IN ('name_rate_limited', 'failed')),
  told          boolean NOT NULL DEFAULT false,
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX bot_discord_apps_bot_user_key ON bot_discord_apps (bot_user_id);
CREATE INDEX bot_discord_apps_user_idx ON bot_discord_apps (user_id);

-- Every token name that is, or is about to be, in the Discord vault: written before the token is, deleted after it is.
-- pending: being saved (a sweep leaves it alone for a few minutes, then it is a leftover); active: a row points at it;
-- retired: a newer token or an unlink replaced it (a sweep deletes it). abandoned: the save lost to another change. closed: nothing may be written there any more. What no row points at is
-- deleted by a sweep (not a young pending one), so a crash leaves nothing behind.
CREATE TABLE discord_secrets (
  ref        text PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  state      text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'active', 'abandoned', 'retired')),
  closed     boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX discord_secrets_user_idx ON discord_secrets (user_id);

-- A generation is never used twice, not across unlink and attach again: each save takes the next number of this sequence, so
-- each save also has a name of its own in the vault.
CREATE SEQUENCE discord_app_generation AS integer;
