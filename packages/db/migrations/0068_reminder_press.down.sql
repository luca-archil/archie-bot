-- The buttons under reminders that were sent do nothing any more; what was set with them stays.
DROP FUNCTION reminder_press(text, text, text, uuid, text);
DROP TABLE reminder_cards;
