-- Every tool can now go through the relay, where its owner allows each call. Until now only these three could, and the others were off
-- there while still turned on for a bot. They stay off there until the owner turns them on again (packages/connectors/src/connections.js).
-- Only a mark: without the relay these tools work, and go on working for the same bots.
ALTER TABLE connections ADD COLUMN ask_again boolean NOT NULL DEFAULT false;
UPDATE connections SET ask_again = true WHERE provider LIKE 'mcp:%' AND host NOT IN ('mcp.linear.app', 'api.githubcopilot.com', 'mcp.notion.com');
