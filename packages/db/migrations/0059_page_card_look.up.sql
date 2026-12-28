-- A card on archie's own page in parts, so that the page can draw it: CardLook (packages/core/src/interfaces.js). Its text stays what was asked, whole.
-- Written once with the message and never changed: none of the services has the right to.
ALTER TABLE page_messages ADD COLUMN look jsonb CHECK (jsonb_typeof(look) = 'object');
