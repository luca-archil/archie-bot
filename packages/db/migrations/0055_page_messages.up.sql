-- What was said on the page. bot_id: the bot it was said to or by, null for archie itself. mine: the owner wrote it. buttons: of a card, [{ action, label }].
CREATE TABLE page_messages (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  bot_id     uuid,
  mine       boolean NOT NULL DEFAULT false,
  text       text NOT NULL CHECK (char_length(text) <= 40000),
  buttons    jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(buttons) = 'array'),
  created_at timestamptz NOT NULL DEFAULT now(),
  changed_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (bot_id, user_id) REFERENCES bots (id, user_id) ON DELETE CASCADE
);
CREATE INDEX page_messages_bot_idx ON page_messages (user_id, bot_id, id);

-- What the gateway has yet to take in: a message of the owner's, or, with an action, their press of a button on one. taken_at: when it last began.
CREATE TABLE page_inbox (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  message_id bigint NOT NULL REFERENCES page_messages (id) ON DELETE CASCADE,
  action     text,
  created_at timestamptz NOT NULL DEFAULT now(),
  taken_at   timestamptz
);
CREATE INDEX page_inbox_message_idx ON page_inbox (message_id);
-- A card is pressed once at a time.
CREATE UNIQUE INDEX page_inbox_press_idx ON page_inbox (message_id) WHERE action IS NOT NULL;

-- The rights runtime.js gives: only the page says something for the owner to be taken in, and only the other two change what a message says.
DO $rights$
DECLARE s text := current_schema();
BEGIN
  EXECUTE format('GRANT SELECT, INSERT, DELETE ON %I.page_messages TO archie_web', s);
  EXECUTE format('GRANT SELECT, INSERT ON %I.page_inbox TO archie_web', s);
  EXECUTE format('GRANT SELECT, INSERT, DELETE, UPDATE (text, buttons, changed_at) ON %I.page_messages TO archie_worker', s);
  EXECUTE format('GRANT SELECT (id, user_id, mine), INSERT, UPDATE (text, buttons, changed_at) ON %I.page_messages TO archie_gateway', s);
  EXECUTE format('GRANT SELECT (id), DELETE ON %I.page_inbox TO archie_gateway', s);
  EXECUTE format('GRANT USAGE ON SEQUENCE %I.page_messages_id_seq TO archie_web, archie_worker, archie_gateway', s);
  EXECUTE format('GRANT USAGE ON SEQUENCE %I.page_inbox_id_seq TO archie_web', s);
END
$rights$;

-- What the gateway takes in next: the oldest that nobody has begun, or whose gateway was gone before it was done. This is all it can read of what was
-- said: the text only of the owner's own message while it is being taken in, never an answer or a card, also not when a button on it was pressed.
-- A press has no action any more once its card has ended, which is when it lost its buttons: it counts for nothing.
CREATE FUNCTION page_inbox_take() RETURNS TABLE (id text, action text, late boolean, message text, "user" uuid, bot uuid, text text)
LANGUAGE sql SECURITY DEFINER AS $f$
  UPDATE page_inbox i SET taken_at = now() FROM page_messages m WHERE m.id = i.message_id AND i.id = (
      SELECT n.id FROM page_inbox n WHERE n.taken_at IS NULL OR n.taken_at < now() - interval '1 minute' ORDER BY n.id LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING i.id::text, CASE WHEN m.buttons <> '[]' THEN i.action END, i.created_at < now() - interval '10 minutes', m.id::text, m.user_id, m.bot_id, CASE WHEN m.mine AND i.action IS NULL THEN m.text END;
$f$;

-- For the worker, now and then: only the newest messages with each bot are kept, and of what archie itself said. What the gateway has yet to take in
-- stays, and so does a card that can still be pressed (for 30 days: none is good for longer). They are locked first, and what waits is looked at after
-- that: a press that is being written keeps its card, and one that comes later finds the card gone and is refused, never taken along unseen.
CREATE FUNCTION page_messages_sweep() RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE old bigint[];
BEGIN
  old := ARRAY(SELECT m.id FROM page_messages m JOIN (SELECT o.id, row_number() OVER (PARTITION BY o.user_id, o.bot_id ORDER BY o.id DESC) AS n FROM page_messages o) k ON k.id = m.id
    WHERE k.n > 300 AND (m.buttons = '[]' OR m.created_at < now() - interval '30 days') FOR UPDATE OF m SKIP LOCKED);
  DELETE FROM page_messages m WHERE m.id = ANY (old) AND NOT EXISTS (SELECT 1 FROM page_inbox i WHERE i.message_id = m.id);
END
$f$;

DO $grants$
DECLARE
  s text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.page_inbox_take() SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.page_inbox_take() FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.page_inbox_take() TO %I', s, 'archie_gateway');
  EXECUTE format('ALTER FUNCTION %I.page_messages_sweep() SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.page_messages_sweep() FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.page_messages_sweep() TO %I', s, 'archie_worker');
END
$grants$;
