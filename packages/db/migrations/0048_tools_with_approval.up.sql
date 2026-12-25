-- Every tool can now go through the relay, where its owner allows each call. Which bots its owner turned a tool on for there, as against
-- without the relay or before this: only those count at the relay (packages/connectors/src/connections.js). No is the default, so
-- nothing that is on today, and nothing an older image writes, counts as a yes there. Without the relay it means nothing.
ALTER TABLE bot_connections ADD COLUMN with_approval boolean NOT NULL DEFAULT false;
