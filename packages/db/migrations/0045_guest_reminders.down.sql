-- What others asked to be reminded of goes with the table.
DROP FUNCTION guest_reminder_set(uuid, uuid, timestamptz, text);
DROP TABLE guest_reminders;
ALTER TABLE bots DROP COLUMN guest_reminders;
