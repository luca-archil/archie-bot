-- What somebody other than its owner can use through a bot, once they may talk to it at all (bot_discord_apps.guests, bot_slack_apps.guests).
-- Nothing until the owner turns it on, for each bot and each tool. The names are those of packages/db/src/guest-tools.js; the web service sets it.
ALTER TABLE bots ADD COLUMN guest_tools text[] NOT NULL DEFAULT '{}' CHECK (guest_tools <@ ARRAY['web_search'] AND array_position(guest_tools, NULL) IS NULL);
