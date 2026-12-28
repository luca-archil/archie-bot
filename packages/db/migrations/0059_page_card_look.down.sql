DROP TRIGGER page_messages_over ON page_messages;
DROP FUNCTION page_messages_over();
DROP INDEX page_messages_cards_idx;
ALTER TABLE page_messages DROP COLUMN look;
