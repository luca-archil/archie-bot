DROP FUNCTION ask_tool_approval(uuid, uuid, uuid, uuid, uuid, text, text, text, integer, text, integer, integer);
DROP FUNCTION mint_relay_grant(text, uuid, uuid, uuid, uuid, uuid, integer);
DROP INDEX tool_approvals_one_pending_idx;
ALTER TABLE relay_grants DROP COLUMN access_gen;
ALTER TABLE relay_grants DROP COLUMN claim_id;
ALTER TABLE bot_connections DROP COLUMN access_gen;
DROP SEQUENCE bot_connections_gen_seq;
