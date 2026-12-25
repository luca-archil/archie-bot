-- May this bot, when somebody asks it something, list the channels that it and that person can both read, and read their latest messages
-- (apps/worker/src/channels.js)? Off until the owner turns it on, for each bot: for the owner, and for others where the owner lets them talk to it. The web service sets it.
ALTER TABLE bots ADD COLUMN read_channels boolean NOT NULL DEFAULT false;
