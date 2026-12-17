-- How many people's machines may run at once (ARCHIE_MAX_MACHINES). Each running one has a numbered place, so two
-- processes can't give out the same one. A place is taken before its machine starts; see packages/provision/src/room.js.
CREATE TABLE machine_slots (
  slot      integer PRIMARY KEY CHECK (slot > 0),
  user_id   uuid NOT NULL UNIQUE REFERENCES users (id) ON DELETE CASCADE,
  taken_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- When a request to make their machine was sent, until it is clearly answered: there may be one we have no id of.
  create_sent_at timestamptz,
  create_attempt uuid  -- which request that was: a late answer to an older one says nothing about it
);

-- How often this work was put back because there was no room. The person is told the first time.
ALTER TABLE runs ADD COLUMN waits integer NOT NULL DEFAULT 0;
ALTER TABLE chores ADD COLUMN waits integer NOT NULL DEFAULT 0;

-- When a tool was disconnected or taken from a bot, until the person's sandbox is known to be without it. With no room the
-- sandbox stays asleep as it was, and whatever wakes it next has to take the tool out before anything runs there.
ALTER TABLE connections ADD COLUMN taken_off_at timestamptz;
UPDATE connections SET taken_off_at = clock_timestamp() WHERE status = 'revoked' AND provider LIKE 'mcp:%';

-- Put a run back that had no room: not a try, and all at once, so a crash can't leave it looking interrupted.
CREATE FUNCTION wait_for_room(run_key uuid, owner_claim uuid, wake_id uuid, retry_delay integer)
RETURNS text LANGUAGE plpgsql AS $$
DECLARE changed text;
BEGIN
  changed := finish_unstarted_run(run_key, owner_claim, wake_id, retry_delay, false);
  IF changed = 'queued' THEN
    UPDATE runs SET attempts = attempts - 1, waits = waits + 1 WHERE id = run_key;
  END IF;
  RETURN changed;
END;
$$;
