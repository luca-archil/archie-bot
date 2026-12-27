// The owner's chat with their bots on archie's own page. The page writes what they say, the gateway takes it in like a message from Slack or Discord,
// and the gateway and the worker write the answers. apps/web/src/page-chat.js is the surface.

/**
 * said: the longest message the owner can send. part: where a long answer is cut. text: the longest message there can be (an approval card is never cut).
 * keep: how many messages with one bot are kept, the newest ones.
 */
export const PAGE_CHAT = Object.freeze({ said: 4000, part: 4000, text: 40_000, keep: 300 });

/** Migration 0055. */
export function pageChatSql() {
  return `-- What was said on the page. bot_id: the bot it was said to or by, null for archie itself. mine: the owner wrote it. buttons: of a card, [{ action, label }].
CREATE TABLE page_messages (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  bot_id     uuid,
  mine       boolean NOT NULL DEFAULT false,
  text       text NOT NULL CHECK (char_length(text) <= ${PAGE_CHAT.text}),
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

-- The rights runtime.js gives: only the page says something for the owner to be taken in, and only the other two change what a message says.
DO $rights$
DECLARE s text := current_schema();
BEGIN
  EXECUTE format('GRANT SELECT, INSERT, DELETE ON %I.page_messages TO archie_web', s);
  EXECUTE format('GRANT SELECT, INSERT ON %I.page_inbox TO archie_web', s);
  EXECUTE format('GRANT SELECT, INSERT, DELETE, UPDATE (text, buttons, changed_at) ON %I.page_messages TO archie_worker', s);
  EXECUTE format('GRANT SELECT (id, user_id, bot_id, mine, text), INSERT, UPDATE (text, buttons, changed_at) ON %I.page_messages TO archie_gateway', s);
  EXECUTE format('GRANT SELECT (id, message_id, action, created_at, taken_at), UPDATE (taken_at), DELETE ON %I.page_inbox TO archie_gateway', s);
  EXECUTE format('GRANT USAGE ON SEQUENCE %I.page_messages_id_seq TO archie_web, archie_worker, archie_gateway', s);
  EXECUTE format('GRANT USAGE ON SEQUENCE %I.page_inbox_id_seq TO archie_web', s);
END
$rights$;
`;
}

/**
 * Where a card for the owner goes first, for an ORDER BY over owner_dms d: a bot they asked something on the page asks back there, every other one in the
 * chat they wrote to last. asked: the row the card is about, with its run_id.
 */
export const dmOrder = (asked) => `(d.surface = 'web') = coalesce((SELECT r.reply_to->>'surface' = 'web' FROM runs r WHERE r.id = ${asked}.run_id), false) DESC, d.verified_at DESC`;
