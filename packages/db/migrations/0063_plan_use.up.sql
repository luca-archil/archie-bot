-- weight: how much of the plan it took, compared with the others (packages/db/src/plan-use.js). Unknown for what was recorded before this.
-- used_for: what it was for when it wasn't a run, which says that itself.
ALTER TABLE usage_events ADD COLUMN weight numeric CHECK (weight >= 0), ADD COLUMN used_for text CHECK (used_for IN ('guest', 'join', 'check_in'));
