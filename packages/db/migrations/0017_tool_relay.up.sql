-- The tool relay: a bot's run reaches a person's outside tool only through archie, with a short-lived grant bound to one
-- owner, bot, run and connection (as it was when the grant was made: its vault entry and address). Only a hash is kept.
-- A grant is good only while all of that still holds; the relay checks it on every request (connectors/src/relay).
CREATE TABLE relay_grants (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash     text NOT NULL UNIQUE,
  user_id        uuid NOT NULL,
  bot_id         uuid NOT NULL,
  run_id         uuid NOT NULL,
  connection_id  uuid NOT NULL,
  secret_ref     text,
  url            text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz NOT NULL,
  revoked_at     timestamptz,
  FOREIGN KEY (run_id, user_id) REFERENCES runs (id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (bot_id, user_id) REFERENCES bots (id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (connection_id, user_id) REFERENCES connections (id, user_id) ON DELETE CASCADE
);
-- One live grant per run and tool: making a new one takes the old one away.
CREATE UNIQUE INDEX relay_grants_live_idx ON relay_grants (run_id, connection_id) WHERE revoked_at IS NULL;
CREATE INDEX relay_grants_expiry_idx ON relay_grants (expires_at);
