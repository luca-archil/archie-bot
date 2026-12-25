// What a bot and the people who talk to it said to each other lately, so that a new message doesn't start from nothing. Each row is one exchange, and
// belongs to one place: the owner's direct messages with the bot, on whatever service ('private'), or one channel. apps/worker/src/talk.js says which,
// and only the worker reads and writes it. The gateway and the page have no right on it: other people's messages are in it.

/** days: how long an exchange is kept. perPlace: the newest ones kept of each place. text: of each side, in characters. */
export const TALK_LIMITS = Object.freeze({ days: 30, perPlace: 50, text: 2000 });

/** Migration 0040. */
export function talkSql() {
  return `-- who: somebody other than the owner (as in guest_messages), or null. said: null when the bot spoke first. tools: the owner's own tools may have
-- helped with the answer, or it was made from one they may have helped with, so it is never given to a bot that can carry it out of the channel with a search.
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

-- had_tools: the bot was ever let use a connected tool. Never taken back: its notes and conversations can still hold what it read there.
-- forgot_at: when the owner last had it forget everything. An answer that was begun before that isn't kept any more.
ALTER TABLE bots ADD COLUMN had_tools boolean NOT NULL DEFAULT false, ADD COLUMN forgot_at timestamptz;
UPDATE bots b SET had_tools = true WHERE EXISTS (SELECT 1 FROM connections c WHERE c.user_id = b.user_id) OR EXISTS (SELECT 1 FROM tool_approvals a WHERE a.bot_id = b.id);
-- The same for one answer to somebody else.
ALTER TABLE guest_messages ADD COLUMN from_tools boolean NOT NULL DEFAULT false;

-- The owner has the bot forget everything. All the page can do with these rows. First the mark: it waits for an answer that is being kept right
-- now, which the second statement then sees, and one that is kept later sees the mark.
CREATE FUNCTION bot_talk_forget(p_user uuid, p_bot uuid) RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$
  UPDATE bots SET forgot_at = clock_timestamp() WHERE user_id = p_user AND id = p_bot;
  DELETE FROM talk WHERE user_id = p_user AND bot_id = p_bot;
$f$;
`;
}
