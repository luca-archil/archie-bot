DROP TABLE IF EXISTS owner_dms;
ALTER TABLE identities DROP CONSTRAINT IF EXISTS identities_owner_key;
DROP TABLE IF EXISTS tool_approvals;
