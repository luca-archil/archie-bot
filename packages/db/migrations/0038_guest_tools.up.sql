-- What somebody other than its owner can use through a bot, once they may talk to it at all (bot_discord_apps.guests, bot_slack_apps.guests).
-- guest_tools_rev counts every time one was turned off: an answer that was given a tool before that ends, also when it is on again.
-- Nothing until the owner turns it on, for each bot and each tool. The names are those of packages/db/src/guest-tools.js; the web service sets it.
ALTER TABLE bots ADD COLUMN guest_tools text[] NOT NULL DEFAULT '{}' CHECK (guest_tools <@ ARRAY['web_search'] AND array_position(guest_tools, NULL) IS NULL),
  ADD COLUMN guest_tools_rev integer NOT NULL DEFAULT 0;
