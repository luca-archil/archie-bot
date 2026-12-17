-- Outside tools (MCP servers) a person connected. provider is 'mcp:<name>'; their own Anthropic key stays 'anthropic'.
-- The key or sign-in is in the vault under secret_ref, never here.
ALTER TABLE connections
  ADD COLUMN name text,
  ADD COLUMN url text,
  ADD COLUMN host text,
  ADD COLUMN auth text CHECK (auth IN ('none', 'key', 'sign_in')),
  ADD COLUMN expires_at timestamptz,    -- of a sign-in's current token; null: it doesn't say
  ADD CONSTRAINT connections_tool_check CHECK (
    (provider LIKE 'mcp:%') = (url IS NOT NULL)
    AND (url IS NULL OR (name IS NOT NULL AND host IS NOT NULL AND auth IS NOT NULL AND provider = 'mcp:' || name)));
-- A key is added to every request to its address, so one person can't have two for the same one.
CREATE UNIQUE INDEX connections_host_idx ON connections (user_id, host) WHERE host IS NOT NULL;

-- Every vault entry ever written for a tool, until it's known to be deleted there. The rows of connections only have
-- the one in use. closed: nothing may be written there any more. Set before the entry is deleted; the vault looks at it
-- while it holds its lock, so a late write is either over before the delete or doesn't happen.
CREATE TABLE connection_secrets (
  ref text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  closed boolean NOT NULL DEFAULT false
);
CREATE INDEX connection_secrets_user_idx ON connection_secrets (user_id);
