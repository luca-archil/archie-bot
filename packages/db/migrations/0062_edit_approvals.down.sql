DROP FUNCTION tool_approval_change(uuid, uuid, text, text, text, text, jsonb);
DROP FUNCTION tool_approval_open(uuid, uuid, text, text, text, text, text);
ALTER TABLE tool_approvals DROP COLUMN changed_to;
