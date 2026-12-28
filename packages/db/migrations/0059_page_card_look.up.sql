-- A card on archie's own page in parts, so that the page can draw it: CardLook (packages/core/src/interfaces.js). Its text stays what was asked, whole.
-- None of the services has the right to change it once it is written. It goes with the buttons, however the card ends: what a bot wanted to send is not kept in the chat.
ALTER TABLE page_messages ADD COLUMN look jsonb CHECK (jsonb_typeof(look) = 'object');
-- The worker looks at the open cards every few seconds (endLeftCards in packages/db/src/page-chat.js).
CREATE INDEX page_messages_cards_idx ON page_messages (id) WHERE buttons <> '[]';
CREATE FUNCTION page_messages_over() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.look := NULL;
  RETURN NEW;
END $$;
CREATE TRIGGER page_messages_over BEFORE UPDATE OF buttons ON page_messages FOR EACH ROW WHEN (NEW.buttons = '[]') EXECUTE FUNCTION page_messages_over();
