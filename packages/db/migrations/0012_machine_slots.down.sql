ALTER TABLE connections DROP COLUMN taken_off_at;
DROP FUNCTION wait_for_room(uuid, uuid, uuid, integer);
ALTER TABLE chores DROP COLUMN waits;
ALTER TABLE runs DROP COLUMN waits;
DROP TABLE machine_slots;
