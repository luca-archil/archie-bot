-- Every tool can now go through the relay, where its owner allows each call. Until now only these three could, and the others were off
-- while still turned on for a bot. They stay off until the owner turns them on again: this is what turning a tool off for a bot does
-- (packages/connectors/src/connections.js: allow), for each of them. The tool stays connected.
WITH off AS (
  DELETE FROM bot_connections bc USING connections c
   WHERE c.id = bc.connection_id AND c.provider LIKE 'mcp:%' AND c.host NOT IN ('mcp.linear.app', 'api.githubcopilot.com', 'mcp.notion.com')
  RETURNING bc.connection_id)
UPDATE connections SET taken_off_at = clock_timestamp() WHERE id IN (SELECT connection_id FROM off) AND status <> 'revoked';
