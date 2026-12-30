-- Since when all bots of this person are paused; empty while they work. Nothing of theirs starts then, and a message to one is only answered with that.
ALTER TABLE users ADD COLUMN paused_at timestamptz;
DO $grants$ BEGIN
  EXECUTE format('GRANT SELECT (paused_at) ON %I.users TO %I', current_schema(), 'archie_gateway');
END $grants$;
