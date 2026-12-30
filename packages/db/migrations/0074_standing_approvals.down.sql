-- Every rule goes: from here on each call is asked about again.
DROP FUNCTION sweep_standing_approvals();
DROP FUNCTION standing_goes(uuid, uuid, uuid, uuid, uuid, uuid, text, timestamptz, timestamptz);
DROP FUNCTION use_standing_approval(uuid, uuid, uuid, uuid, uuid, text, text, text, text);
DROP FUNCTION tool_approval_always(uuid, uuid, text, text, text, text, integer);
DROP FUNCTION standing_shape(jsonb, text[]);
ALTER TABLE tool_approvals DROP COLUMN rule_id;
DROP TABLE standing_approvals;
