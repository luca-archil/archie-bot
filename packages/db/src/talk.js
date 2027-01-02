// What a bot and the people who talk to it said to each other lately, so that a new message doesn't start from nothing. Each row is one exchange, and
// belongs to one place: the owner's direct messages with the bot, on whatever service ('private'), or one channel. apps/worker/src/talk.js says which,
// and only the worker reads and writes it. The gateway and the page have no right on it: other people's messages are in it. The page reaches the
// owner's own exchanges through the routines at the end.

/** days: how long an exchange is kept. perPlace: the newest ones kept of each channel; own: of the owner's direct messages, where the bot can look back for them.
 * text: of each side of what the owner and the bot said, in characters. part: as much of it goes along with a new message, and no more is kept of what others wrote or were told. */
export const TALK_LIMITS = Object.freeze({ days: 30, perPlace: 50, own: 300, text: 16_000, part: 2000 });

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
  said       text CHECK (char_length(said) <= 2000),
  answer     text NOT NULL CHECK (char_length(answer) <= 2000),
  tools      boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT talk_private_is_the_owners CHECK (place <> 'private' OR who IS NULL),
  FOREIGN KEY (bot_id, user_id) REFERENCES bots (id, user_id) ON DELETE CASCADE
);
CREATE INDEX talk_place_idx ON talk (bot_id, place, id);
CREATE INDEX talk_created_idx ON talk (created_at);

-- had_tools: the bot was ever let use a connected tool. Never taken back: its notes and conversations can still hold what it read there.
-- Bots from before this count as having had one: a tool that was taken away again has left no trace.
-- forgot_at: when the owner last had it forget everything. An answer that was begun before that isn't kept any more.
ALTER TABLE bots ADD COLUMN had_tools boolean NOT NULL DEFAULT true, ADD COLUMN forgot_at timestamptz;
ALTER TABLE bots ALTER COLUMN had_tools SET DEFAULT false;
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

/** Migration 0103. */
export const talkLongSql = () => `-- Long messages are kept whole, so that the bot can look back for any part of them and the page shows and finds all of it.
ALTER TABLE talk DROP CONSTRAINT talk_said_check, DROP CONSTRAINT talk_answer_check,
  ADD CONSTRAINT talk_said_check CHECK (char_length(said) <= ${TALK_LIMITS.text}), ADD CONSTRAINT talk_answer_check CHECK (char_length(answer) <= ${TALK_LIMITS.text});
`;
export const talkLongUndoSql = () => `-- As the version before keeps them: the beginning. Locked first, so that no other long one comes in between.
LOCK TABLE talk IN ACCESS EXCLUSIVE MODE;
UPDATE talk SET said = CASE WHEN char_length(said) > 2000 THEN left(said, 1999) || '…' ELSE said END, answer = CASE WHEN char_length(answer) > 2000 THEN left(answer, 1999) || '…' ELSE answer END
  WHERE char_length(said) > 2000 OR char_length(answer) > 2000;
ALTER TABLE talk DROP CONSTRAINT talk_said_check, DROP CONSTRAINT talk_answer_check,
  ADD CONSTRAINT talk_said_check CHECK (char_length(said) <= 2000), ADD CONSTRAINT talk_answer_check CHECK (char_length(answer) <= 2000);
`;

/** SHOWN: the most rows the page is given of one bot, the newest first. */
export const TALK_SHOWN = 300;

/** Migration 0046, before its grants (routineGrantsSql in runtime.js): the owner sees what a bot remembers of their conversations and removes any of it. */
export function talkPageSql() {
  return `-- What the owner said to this bot and got back, with id. Of what somebody else said, or the bot wrote by itself in a channel (it can be about what
-- others said there), only where and when: no id and no text.
CREATE FUNCTION bot_talk_list(p_user uuid, p_bot uuid) RETURNS TABLE (place text, id text, said text, answer text, at timestamptz) LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT t.place, CASE WHEN o.own THEN t.id::text END, CASE WHEN o.own THEN t.said END, CASE WHEN o.own THEN t.answer END, t.created_at
  FROM talk t, LATERAL (SELECT t.place = 'private' OR (t.who IS NULL AND t.said IS NOT NULL) AS own) o
  WHERE t.user_id = p_user AND t.bot_id = p_bot AND t.created_at > now() - interval '${TALK_LIMITS.days} days' ORDER BY t.id DESC LIMIT ${TALK_SHOWN + 1};
$f$;

-- Removes one of the owner's own exchanges; with no id everything of a place; with no place either, all of it. The bot is locked first: that waits
-- for a run that is being saved right now. Then the mark: what is still being answered can have been told what goes, so neither that answer nor its
-- session is kept (botSince in apps/worker/src/talk.js). For the same reason every conversation with the bot starts a new session at its next
-- message, all in one step. One exchange that isn't there (any more) changes nothing.
CREATE FUNCTION bot_talk_remove(p_user uuid, p_bot uuid, p_place text, p_id bigint) RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$
  SELECT 1 FROM bots WHERE user_id = p_user AND id = p_bot FOR NO KEY UPDATE;
  WITH gone AS (
    DELETE FROM talk t WHERE t.user_id = p_user AND t.bot_id = p_bot AND (t.place = p_place OR (p_place IS NULL AND p_id IS NULL))
      AND (p_id IS NULL OR (t.id = p_id AND (t.place = 'private' OR (t.who IS NULL AND t.said IS NOT NULL)))) RETURNING 1
  ), marked AS (
    UPDATE bots SET forgot_at = clock_timestamp() WHERE user_id = p_user AND id = p_bot AND (p_id IS NULL OR EXISTS (SELECT 1 FROM gone)) RETURNING id)
  UPDATE threads SET session_id = NULL FROM marked WHERE threads.user_id = p_user AND threads.bot_id = marked.id AND threads.session_id IS NOT NULL;
$f$;
`;
}
export const TALK_PAGE_ROUTINES = Object.freeze(['bot_talk_list(uuid, uuid)', 'bot_talk_remove(uuid, uuid, text, bigint)']);

/** Migration 0075, before its grants: the owner searches what all their bots remember of their conversations. */
export function talkSearchSql() {
  return `-- The owner's own exchanges, with all their bots, that have every one of these words: the same ones bot_talk_list gives with their text. Of what
-- somebody else said, or the bot wrote by itself in a channel, nothing: not that it is there, and it takes no other's place. page: it was said in the
-- chat on archie's page (threadOf in apps/worker/src/talk.js). strpos: nothing in a word has a meaning of its own, as it would in a pattern.
CREATE FUNCTION bot_talk_search(p_user uuid, p_words text[]) RETURNS TABLE (bot uuid, place text, page boolean, said text, answer text, at timestamptz) LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT t.bot_id, t.place, COALESCE(starts_with(t.thread, 'web:'), false), t.said, t.answer, t.created_at
  FROM talk t JOIN bots b ON b.id = t.bot_id AND b.user_id = p_user AND b.deleted_at IS NULL
  WHERE t.user_id = p_user AND (t.place = 'private' OR (t.who IS NULL AND t.said IS NOT NULL)) AND t.created_at > now() - interval '${TALK_LIMITS.days} days'
    AND cardinality(p_words) > 0 AND NOT EXISTS (SELECT 1 FROM unnest(p_words) w WHERE strpos(lower(concat_ws(E'\\n', t.said, t.answer)), lower(w)) = 0)
  ORDER BY t.id DESC LIMIT 1000;
$f$;
`;
}
export const TALK_SEARCH_ROUTINES = Object.freeze(['bot_talk_search(uuid, text[])']);
