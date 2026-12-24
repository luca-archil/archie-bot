// What a bot and the people who talk to it said to each other lately, so that a new message doesn't start from nothing. Each row is one exchange, and
// belongs to one place: the owner's direct messages with the bot, on whatever service ('private'), or one channel. apps/worker/src/talk.js says which,
// and only the worker reads and writes it. The gateway and the page have no right on it: other people's messages are in it.

/** days: how long an exchange is kept. perPlace: the newest ones kept of each place. text: of each side, in characters. */
export const TALK_LIMITS = Object.freeze({ days: 30, perPlace: 50, text: 2000 });

/** Migration 0040. */
export function talkSql() {
  return `-- who: somebody other than the owner (as in guest_messages), or null. said: null when the bot spoke first. tools: the owner's own tools may have
-- helped with the answer, so it is never given to a bot that can carry it out of the channel with a search.
CREATE TABLE talk (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id    uuid NOT NULL,
  bot_id     uuid NOT NULL,
  place      text NOT NULL,
  thread     text,
  who        text,
  said       text CHECK (char_length(said) <= ${TALK_LIMITS.text}),
  answer     text NOT NULL CHECK (char_length(answer) <= ${TALK_LIMITS.text}),
  tools      boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT talk_private_is_the_owners CHECK (place <> 'private' OR who IS NULL),
  FOREIGN KEY (bot_id, user_id) REFERENCES bots (id, user_id) ON DELETE CASCADE
);
CREATE INDEX talk_place_idx ON talk (bot_id, place, id);
CREATE INDEX talk_created_idx ON talk (created_at);

-- The owner has the bot forget everything. All the page can do with these rows.
CREATE FUNCTION bot_talk_forget(p_user uuid, p_bot uuid) RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$
  DELETE FROM talk WHERE user_id = p_user AND bot_id = p_bot;
$f$;
`;
}
