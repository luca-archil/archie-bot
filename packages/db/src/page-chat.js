// The owner's chat with their bots on archie's own page. The page writes what they say, the gateway takes it in like a message from Slack or Discord,
// and the gateway and the worker write the answers. apps/web/src/page-chat.js is the surface.
import { FILE_LIMITS } from '@archie/core';
import { routineGrantsSql } from './runtime.js';

/**
 * said: the longest message the owner can send. part: where a long answer is cut. text: the longest message there can be (an approval card is never cut).
 * keep: how many messages with one bot are kept, the newest ones (page_messages_sweep).
 * page: the most that is kept of a web page the owner sent along (sentPagesSql). pageDays: for how long its text is.
 */
export const PAGE_CHAT = Object.freeze({ said: 4000, part: 4000, text: 40_000, keep: 300, page: 30_000, pageDays: 7 });

/** files: also what came with the message (migration 0061). */
const takeSql = (files = false) => `CREATE FUNCTION page_inbox_take() RETURNS TABLE (id text, action text, late boolean, message text, "user" uuid, bot uuid, text text${files ? ', files jsonb' : ''})
LANGUAGE sql SECURITY DEFINER AS $f$
  UPDATE page_inbox i SET taken_at = now() FROM page_messages m WHERE m.id = i.message_id AND i.id = (
      SELECT n.id FROM page_inbox n WHERE n.taken_at IS NULL OR n.taken_at < now() - interval '1 minute' ORDER BY n.id LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING i.id::text, CASE WHEN m.buttons <> '[]' THEN i.action END, i.created_at < now() - interval '10 minutes', m.id::text, m.user_id, m.bot_id, CASE WHEN m.mine AND i.action IS NULL THEN m.text END${files ? ",\n      CASE WHEN m.mine AND i.action IS NULL THEN m.files ELSE '[]' END" : ''};
$f$;`;

/** The run that works on a message m, or will. */
const RUN_OF = "SELECT 1 FROM runs r WHERE r.user_id = m.user_id AND r.status IN ('queued', 'running') AND r.reply_to->>'surface' = 'web' AND r.reply_to->'react'->>'messageId' = m.id::text";
/** files: a message that is being worked on stays too, because what is in its files goes with it (migration 0061). */
const sweepSql = (files = false) => `CREATE FUNCTION page_messages_sweep() RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE old bigint[];
BEGIN
  old := ARRAY(SELECT m.id FROM page_messages m JOIN (SELECT o.id, row_number() OVER (PARTITION BY o.user_id, o.bot_id ORDER BY o.id DESC) AS n FROM page_messages o) k ON k.id = m.id
    WHERE k.n > ${PAGE_CHAT.keep} AND (m.buttons = '[]' OR m.created_at < now() - interval '30 days') FOR UPDATE OF m SKIP LOCKED);
  DELETE FROM page_messages m WHERE m.id = ANY (old) AND NOT EXISTS (SELECT 1 FROM page_inbox i WHERE i.message_id = m.id)${files ? `\n    AND NOT EXISTS (${RUN_OF})` : ''};
END
$f$;`;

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
${takeSql()}

-- For the worker, now and then: only the newest messages with each bot are kept, and of what archie itself said. What the gateway has yet to take in
-- stays, and so does a card that can still be pressed (for 30 days: none is good for longer). They are locked first, and what waits is looked at after
-- that: a press that is being written keeps its card, and one that comes later finds the card gone and is refused, never taken along unseen.
${sweepSql()}

${routineGrantsSql(['page_inbox_take()', 'page_messages_sweep()'])}`;
}

/** Migration 0061. */
export function pageFilesSql() {
  return `-- Files the owner sends with a message on the page. files: what they are, [{ id, name, type, size }], which stays with the message.
ALTER TABLE page_messages ADD COLUMN files jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(files) = 'array');
-- What is in them. No other service has it, so it is kept here until the message is answered (page_files_sweep).
CREATE TABLE page_files (
  id         uuid PRIMARY KEY,
  message_id bigint NOT NULL REFERENCES page_messages (id) ON DELETE CASCADE,
  bytes      bytea NOT NULL CHECK (octet_length(bytes) <= ${FILE_LIMITS.bytes})
);
CREATE INDEX page_files_message_idx ON page_files (message_id);

-- The rights runtime.js gives: the page puts them there and can't read them back, the worker reads them, the gateway neither.
DO $rights$
DECLARE s text := current_schema();
BEGIN
  EXECUTE format('GRANT INSERT ON %I.page_files TO archie_web', s);
  EXECUTE format('GRANT SELECT ON %I.page_files TO archie_worker', s);
END
$rights$;

-- As in 0055, and what the owner's own message came with.
DROP FUNCTION page_inbox_take();
${takeSql(true)}

-- As in 0055, and a message that is being worked on stays: what is in its files would go with it.
DROP FUNCTION page_messages_sweep();
${sweepSql(true)}

-- For the worker, every few seconds: what is in a file goes once nothing is to be done with its message any more, and after a day in any case. The gateway writes
-- the run before it takes the message out of the inbox, so there is no moment without either. After ten minutes in the inbox a message is not acted on (listen in apps/web/src/page-chat.js).
CREATE FUNCTION page_files_sweep() RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$
  DELETE FROM page_files f USING page_messages m WHERE m.id = f.message_id
    AND (m.created_at < now() - interval '1 day' OR NOT EXISTS (SELECT 1 FROM page_inbox i WHERE i.message_id = m.id AND i.created_at > now() - interval '15 minutes')
      AND NOT EXISTS (${RUN_OF}));
$f$;

-- For the page, which can't read them: how much of them there is now, so that it takes in no more than there is room for.
CREATE FUNCTION page_files_size() RETURNS bigint LANGUAGE sql STABLE SECURITY DEFINER AS $f$ SELECT coalesce(sum(octet_length(bytes)), 0)::bigint FROM page_files $f$;

${routineGrantsSql(['page_inbox_take()', 'page_messages_sweep()', 'page_files_sweep()', 'page_files_size()'])}`;
}
/** And back: what is in them goes, and that they were sent. */
export const pageFilesUndoSql = () => `DROP FUNCTION page_files_size();
DROP FUNCTION page_files_sweep();
DROP TABLE page_files;
DROP FUNCTION page_messages_sweep();
DROP FUNCTION page_inbox_take();
ALTER TABLE page_messages DROP COLUMN files;
${takeSql()}
${sweepSql()}

${routineGrantsSql(['page_inbox_take()', 'page_messages_sweep()'])}`;

/** Migration 0067. */
export const sentPagesSql = () => `-- A web page the owner sent along with a message, from the browser extension: { title, url, text, part?, cut? }. The gateway never sees it: the worker
-- gives it to the bot as background, and archie's page shows its title and address. None of the services can change it once it is written.
ALTER TABLE page_messages ADD COLUMN page jsonb CHECK (page IS NULL OR (mine AND bot_id IS NOT NULL AND jsonb_typeof(page) = 'object'));
CREATE INDEX page_messages_pages_idx ON page_messages (created_at) WHERE page ? 'text';
-- What the page said is kept for ${PAGE_CHAT.pageDays} days, for a run that had to wait. Its title and address stay with the message.
CREATE FUNCTION page_texts_sweep() RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$
  UPDATE page_messages SET page = page - 'text' WHERE page ? 'text' AND created_at < now() - interval '${PAGE_CHAT.pageDays} days';
$f$;

${routineGrantsSql(['page_texts_sweep()']).trimEnd()}
`;
/** And its undoing: what was sent along goes. */
export const sentPagesDownSql = () => `DROP FUNCTION page_texts_sweep();
ALTER TABLE page_messages DROP COLUMN page;
`;

/**
 * Where the first card for the owner may go, for a WHERE over owner_dms d: what a bot asks about something said on the page is asked there first, and not at all when
 * the page can't be written to now. Whether the other direct messages get it too is up to who asks (tool-cards.js). asked: the row the card is about, with its run_id.
 */
export const dmFits = (asked) => `(d.surface = 'web' OR NOT EXISTS (SELECT 1 FROM runs r WHERE r.id = ${asked}.run_id AND r.reply_to->>'surface' = 'web'))`;
/** And of those the first: the chat they wrote to last, the page only without one. */
export const DM_ORDER = "d.surface = 'web', d.verified_at DESC";
/**
 * For the first card, the only one that makes a sound: where the run was asked, that service and then that workspace. Once a try of it has failed, first where they wrote since.
 * asked: as for dmFits, with its created_at and card_tries (this try counted).
 */
export const firstDm = (asked) => `(${asked}.card_tries > 1 AND d.surface <> 'web' AND d.verified_at > ${asked}.created_at) DESC, (SELECT (r.reply_to->>'surface' = d.surface)::int + (r.reply_to->>'surface' = d.surface AND r.reply_to->>'workspaceId' IS NOT DISTINCT FROM d.workspace_id)::int FROM runs r WHERE r.id = ${asked}.run_id) DESC NULLS LAST, ${DM_ORDER}`;
/** Written with the first card's card_ref: when it went out. Until then card_after says when to try next, and always a minute ahead. */
export const CARD_OUT = "card_after = now() + interval '1 minute'";
const firstOut = (asked) => `(${asked}.card_after - interval '1 minute')`;
/**
 * The same card elsewhere may go out now: at once where a card can come without a sound (quiet: the SQL of those services, a text[], or null for all), and elsewhere only when nobody
 * has answered the first one for a while, as the phone rings once more then. asked: as above, with card_after and expires_at, once its first card is out; d: that direct message.
 */
export const copyDue = (asked, quiet) => `(${quiet}::text[] IS NULL OR d.surface = ANY (${quiet}::text[]) OR ${firstOut(asked)} < now() - least(interval '3 minutes', (${asked}.expires_at - ${firstOut(asked)}) / 2))`;

const UUID = '[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}';
/** What the cards on the page ask about, by how the id of their first button begins. */
const ASKED = { tool: 'tool_approvals', wake: 'asked_changes' };
/** And where the same question's other cards are. */
const OTHERS = { tool: ['tool_cards', 'approval_id'], wake: ['asked_cards', 'asked_id'] };
/** Which question a card on the page asks: { kind, id }. Null for another message, and for buttons that ask something else. */
export function askedBy(buttons) {
  const [, kind, id] = new RegExp(`^(tool|wake):ok:(${UUID})(?::[a-z]+)?$`).exec(buttons?.[0]?.action ?? '') ?? [];
  return kind ? { kind, id } : null;
}
/** On a card whose question has got another card, which is the one to answer. */
export const ASKED_AGAIN = 'This was asked again on another card.';
/**
 * For the worker, after it has closed the cards it knows of: no card on the page keeps what it asked once it can't be answered any more. Also one that was
 * allowed and is still being sent, one that was written but never noted down (the worker stopped in between, or another try took its place), and one whose
 * closing failed. Whoever can close it still says how it ended.
 */
export const endLeftCards = (db, kind) => db.query(`UPDATE page_messages m SET buttons = '[]', changed_at = now(),
    text = CASE WHEN EXISTS (SELECT 1 FROM ${ASKED[kind]} a WHERE a.id::text = split_part(m.buttons->0->>'action', ':', 3) AND a.status IN ('approved', 'consumed')) THEN 'Allowed.'
      WHEN EXISTS (SELECT 1 FROM ${ASKED[kind]} a WHERE a.id::text = split_part(m.buttons->0->>'action', ':', 3) AND a.status = 'pending' AND a.expires_at > now()) THEN '${ASKED_AGAIN}' ELSE 'That request is over.' END
  WHERE m.buttons <> '[]' AND m.buttons->0->>'action' ~ '^${kind}:ok:${UUID}(:[a-z]+)?$' AND NOT EXISTS (SELECT 1 FROM ${ASKED[kind]} a WHERE a.id::text = split_part(m.buttons->0->>'action', ':', 3)
    AND a.status = 'pending' AND a.expires_at > now() AND (a.card_ref IS NULL OR a.card_surface = 'web' AND a.card_ref->>'messageId' = m.id::text
      OR EXISTS (SELECT 1 FROM ${OTHERS[kind][0]} c WHERE c.${OTHERS[kind][1]} = a.id AND c.surface = 'web' AND (c.ref IS NULL AND c.tries > 0 OR c.ref->>'messageId' = m.id::text))))`);

const OVER = 'This ended when the chat on this page was turned off.';
/**
 * For the worker while the chat is off: what was asked on the page is over, also what was allowed there but not used yet, and no card keeps its buttons or
 * what it asked, whichever of its cards counts by now; a reminder keeps its words. A press that still waits finds the buttons gone (page_inbox_take), so switching the chat on again brings nothing back.
 */
export const endPageCards = (db) => db.query(`WITH tools AS (UPDATE tool_approvals SET status = 'cancelled' WHERE card_surface = 'web' AND status IN ('pending', 'approved')),
    changes AS (UPDATE asked_changes SET status = 'expired' WHERE status = 'pending'
      AND (card_surface = 'web' OR EXISTS (SELECT 1 FROM runs r WHERE r.id = run_id AND r.reply_to->>'surface' = 'web')))
  UPDATE page_messages SET text = CASE WHEN buttons->0->>'action' LIKE 'remind:%' THEN text ELSE $1 END, buttons = '[]', changed_at = now() WHERE buttons <> '[]'`, [OVER]);
