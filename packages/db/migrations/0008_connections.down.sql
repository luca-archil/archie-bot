DROP TABLE connection_secrets;
DELETE FROM connections WHERE provider LIKE 'mcp:%';
DROP INDEX connections_host_idx;
ALTER TABLE connections DROP CONSTRAINT connections_tool_check,
  DROP COLUMN name, DROP COLUMN url, DROP COLUMN host, DROP COLUMN auth, DROP COLUMN expires_at;
