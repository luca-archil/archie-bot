-- How many people's machines may run at once (ARCHIE_MAX_MACHINES). Each running one has a numbered place, so two
-- processes can't give out the same one. A place is taken before its machine starts; see packages/provision/src/room.js.
CREATE TABLE machine_slots (
  slot      integer PRIMARY KEY CHECK (slot > 0),
  user_id   uuid NOT NULL UNIQUE REFERENCES users (id) ON DELETE CASCADE,
  taken_at  timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- How often this work was put back because there was no room. The person is told the first time.
ALTER TABLE runs ADD COLUMN waits integer NOT NULL DEFAULT 0;
ALTER TABLE chores ADD COLUMN waits integer NOT NULL DEFAULT 0;
