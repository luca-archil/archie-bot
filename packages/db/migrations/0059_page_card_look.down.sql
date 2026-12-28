DROP TRIGGER page_messages_over ON page_messages;
DROP FUNCTION page_messages_over();
ALTER TABLE page_messages DROP COLUMN look;
