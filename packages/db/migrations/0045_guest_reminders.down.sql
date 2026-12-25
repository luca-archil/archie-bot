-- What others asked to be reminded of goes with the table.
DROP FUNCTION guest_reminder_set(uuid, uuid, timestamptz, text);
DROP TRIGGER guest_reminders_off ON bots;
DROP FUNCTION guest_reminders_off();
DROP TABLE guest_reminders;
ALTER TABLE guest_messages DROP COLUMN reminded;
ALTER TABLE bots DROP COLUMN guest_reminders;
