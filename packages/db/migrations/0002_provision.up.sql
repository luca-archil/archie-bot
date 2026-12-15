-- Step 4 (feat/provision): one sandbox and one home disk per user (plan decision 6).
-- These ids are provisioning's ownership records: only resources recorded here are ever stopped,
-- remounted or deleted. bots.sandbox_id (from 0001, one sandbox per bot) is no longer used.
ALTER TABLE users ADD COLUMN home_disk_id text UNIQUE;
ALTER TABLE users ADD COLUMN sandbox_id text UNIQUE;
