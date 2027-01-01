import { routineGrantsSql } from './runtime.js';

// Somebody who asks in a channel can answer the card right there, without the others seeing what it is about. The channel gets a note that says only that an answer
// is waited for, with a button; the card itself is shown to the one who asked alone, when they press it. The cards in their direct messages stay as they are
// (tool-cards.js), and the answer here counts for the same request, so the first one is the only one.

/** The one who asked, in the service they asked in, and still the same person's account there. */
export const askerSql = (id = 'approval_id', asked = 'p_approval') => `n.${id} = ${asked} AND n.user_id = p_user AND n.place->>'surface' = p_surface AND coalesce(n.place->>'workspaceId', '') = p_workspace AND n.place->>'externalUserId' = p_actor
      AND EXISTS (SELECT 1 FROM identities i JOIN users u ON u.id = i.user_id AND u.deleting_at IS NULL WHERE i.user_id = n.user_id AND i.surface = p_surface AND i.workspace_id = p_workspace AND i.external_user_id = p_actor)`;
const ASKER = askerSql();

/** Through the app the note is a message of: a bot's own, as it is now (the generation is a new one with each token), or the shared one. a: the request. */
export const APP = `(n.place->>'via' IS NULL AND p_via IS NULL OR n.place->>'via' = p_via AND EXISTS (SELECT 1 FROM bot_discord_apps d WHERE d.bot_id = a.bot_id AND d.user_id = a.user_id
        AND p_via = 'discord:' || d.app_id AND d.version = p_gen AND d.status = 'ok'))`;
/**
 * Can the bot of request a have words of its owner's mail? As the worker asks before it posts a note (mail() in packages/connectors/src/relay/approvals.js), word for word: a test
 * there says so when one of them changes, which then needs a migration. A note stays where it is, and what the bot can know may have changed since.
 */
export const NOTE_MAIL = `((WITH RECURSIVE line AS (
          SELECT id, bot_id, had_mail, handed_from FROM runs WHERE id = a.run_id AND user_id = a.user_id
          UNION SELECT r.id, r.bot_id, r.had_mail, r.handed_from FROM runs r JOIN line l ON r.id = l.handed_from WHERE r.user_id = a.user_id),
        part AS (SELECT a.bot_id AS bot_id UNION SELECT bot_id FROM line),
        near AS (SELECT bot_id FROM part UNION SELECT other.bot_id FROM part JOIN shared_folder_bots mine ON mine.bot_id = part.bot_id
          JOIN shared_folders f ON f.id = mine.folder_id AND f.deleted_at IS NULL JOIN shared_folder_bots other ON other.folder_id = f.id)
        SELECT EXISTS (SELECT 1 FROM line WHERE had_mail)
          OR EXISTS (SELECT 1 FROM near JOIN bot_connections bc ON bc.bot_id = near.bot_id AND bc.user_id = a.user_id JOIN connections c ON c.id = bc.connection_id AND c.host = 'gmailmcp.googleapis.com')) OR (WITH RECURSIVE kin AS (
          SELECT a.bot_id AS bot_id
          UNION SELECT n.bot_id FROM kin CROSS JOIN LATERAL (
            SELECT f.bot_id FROM runs r JOIN runs f ON f.id = r.handed_from AND f.user_id = r.user_id WHERE r.bot_id = kin.bot_id AND r.user_id = a.user_id
            UNION ALL SELECT other.bot_id FROM folder_bots_ever mine JOIN folder_bots_ever other ON other.folder_id = mine.folder_id WHERE mine.bot_id = kin.bot_id) n)
        SELECT EXISTS (SELECT 1 FROM kin JOIN runs r ON r.bot_id = kin.bot_id AND r.user_id = a.user_id AND r.had_mail)
          OR EXISTS (SELECT 1 FROM kin JOIN bots b ON b.id = kin.bot_id AND b.mail_unknown)
          OR EXISTS (SELECT 1 FROM kin JOIN bot_connections bc ON bc.bot_id = kin.bot_id AND bc.user_id = a.user_id JOIN connections c ON c.id = bc.connection_id AND c.host = 'gmailmcp.googleapis.com')))`;

/** The same for a bot's own Slack app (migration 0088), which is in one workspace, and only while it answers in channels: its owner can switch that off. */
export const SLACK = `(n.place->>'via' = p_via AND EXISTS (SELECT 1 FROM bot_slack_apps d WHERE d.bot_id = a.bot_id AND d.user_id = a.user_id AND p_surface = 'slack'
        AND p_via = 'slack:' || d.app_id AND d.team_id = p_workspace AND d.version = p_gen AND d.status = 'ok' AND d.channels))`;
const SLACK_APP = `IF p_via LIKE 'slack:%' THEN
    PERFORM 1 FROM bot_slack_apps d WHERE d.user_id = p_user AND p_via = 'slack:' || d.app_id AND d.version = p_gen AND d.status = 'ok' AND d.channels FOR UPDATE;
    IF NOT FOUND THEN RETURN; END IF;
  ELS`;
export const WORKS = `  -- Its buttons reach us, then: the next cards needn't say what to do when they don't.
  UPDATE bot_slack_apps d SET buttons_app = d.app_id WHERE d.user_id = p_user AND p_via = 'slack:' || d.app_id AND d.buttons_app IS DISTINCT FROM d.app_id;
`;
/**
 * How a press on a private card in a channel begins: what it goes by is locked, and it ends there when that isn't so any more. lock: of the owner. The same for what an owner asked for in
 * chat (asked-notes.js).
 */
export const pressBeginsSql = ({ slack = true, lock = 'FOR SHARE' } = {}) => `  -- In the order a removal from the list and disconnecting take them (people.js): the list, the owner, the account pressed with, the request; the app after its owner. So each of those
  -- comes before this press or after all of it, and what is looked at below is as of then.
  PERFORM pg_advisory_xact_lock_shared('people_policy'::regclass::oid::bigint);
  IF EXISTS (SELECT 1 FROM people_policy) AND people_may(p_surface || ':' || p_actor, false) IS NOT TRUE THEN RETURN; END IF;
  PERFORM 1 FROM users u WHERE u.id = p_user AND u.deleting_at IS NULL ${lock};
  IF NOT FOUND THEN RETURN; END IF;
  ${slack ? SLACK_APP : ''}IF p_via IS NOT NULL THEN
    PERFORM 1 FROM bot_discord_apps d WHERE d.user_id = p_user AND p_via = 'discord:' || d.app_id AND d.version = p_gen AND d.status = 'ok' FOR SHARE;
    IF NOT FOUND THEN RETURN; END IF;
  END IF;
  PERFORM 1 FROM identities i WHERE i.user_id = p_user AND i.surface = p_surface AND i.workspace_id = p_workspace AND i.external_user_id = p_actor FOR KEY SHARE;
  IF NOT FOUND THEN RETURN; END IF;
`;
/**
 * Through a bot's own app: also the one it was asked through, and not only the one there is now. With a new token it is another one. And not in a channel its owner made the bot silent in
 * since (quiet_there, 0090). The cards elsewhere stay.
 */
export const STILL = "(p_via IS NULL OR n.place->>'gen' = p_gen::text) AND NOT quiet_there(n.place)";
/**
 * Is who pressed on the list of people, when there is one? Asked in the statement that gives what the card says: after that nothing is waited for before it is sent. people_may waits for a
 * change of that list, so that is waited for ahead of it (shows): the statement looks at everything as it is after that, by the clock of then too, and waits for nothing itself.
 */
export const LISTED = "(NOT EXISTS (SELECT 1 FROM people_policy) OR people_may(p_surface || ':' || p_actor, false))";
/** The routine that gives it, around that statement. Not stable: each statement sees what is there when it begins. */
export const shows = (listed, query) => (listed ? `LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE
  v_now timestamptz;
BEGIN
  PERFORM pg_advisory_xact_lock_shared('people_policy'::regclass::oid::bigint);
  v_now := clock_timestamp();
  RETURN QUERY ${query.trimStart().replaceAll('now()', 'v_now')}END
$f$;
` : `LANGUAGE sql STABLE SECURITY DEFINER AS $f$
${query}$f$;
`);
/** still: since migration 0094 (asked-notes.js). */
export const openSql = ({ still = false } = {}) => `-- What the private card says, for the one who asked and nobody else (no row), nor when the bot can have words of their mail by now. Once it is over: only what it came to.
${still ? 'CREATE OR REPLACE' : 'CREATE'} FUNCTION tool_note_open(p_user uuid, p_approval uuid, p_surface text, p_workspace text, p_actor text, p_via text, p_gen integer)
RETURNS TABLE (status text, outcome text, tool text, args_json text, shown jsonb, bot text, left_ms double precision, key uuid) ${shows(still, `  SELECT CASE WHEN a.status IN ('pending', 'approved') AND a.expires_at <= now() THEN 'expired' ELSE a.status END, a.outcome,
      CASE WHEN w.waits THEN a.tool END, CASE WHEN w.waits THEN a.args_json END, CASE WHEN w.waits THEN a.shown END,
      CASE WHEN w.waits THEN (SELECT b.name FROM bots b WHERE b.id = a.bot_id) END,
      CASE WHEN w.waits THEN (EXTRACT(EPOCH FROM a.expires_at - now()) * 1000)::float8 END, CASE WHEN w.waits THEN n.key END
    FROM tool_notes n JOIN tool_approvals a ON a.id = n.approval_id AND a.user_id = n.user_id CROSS JOIN LATERAL (SELECT a.status = 'pending' AND a.expires_at > now() AS waits) w
    WHERE ${ASKER}${still ? ` AND ${STILL} AND ${LISTED}` : ''} AND ${APP} AND NOT ${NOTE_MAIL};
`)}
`;
/** slack: since migration 0088, also through a bot's own Slack app. still: since 0094. */
export const pressSql = ({ slack, still = false }) => `-- The answer on that private card. p_key: only its own buttons have it. The card in the direct message stays the one that counts, and has to be in a direct message that
-- is still its owner's: everything after this (consume, dispatch) goes by that one. made: this press decided; otherwise what the request came to. No row for anybody else.
${slack ? 'CREATE OR REPLACE' : 'CREATE'} FUNCTION tool_note_press(p_user uuid, p_approval uuid, p_yes boolean, p_surface text, p_workspace text, p_actor text, p_key text, p_via text, p_gen integer)
RETURNS TABLE (status text, outcome text, made boolean) LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
${pressBeginsSql({ slack })}${still ? `  -- The bot it was asked through, as the page takes it to make it silent in a channel: that comes before all of this or after it.
  PERFORM 1 FROM bots b WHERE b.user_id = p_user AND b.id = (SELECT (n.place->>'botId')::uuid FROM tool_notes n WHERE n.approval_id = p_approval AND n.user_id = p_user) FOR SHARE;
` : ''}  PERFORM 1 FROM tool_approvals a WHERE a.id = p_approval AND a.user_id = p_user FOR UPDATE;
  IF NOT EXISTS (SELECT 1 FROM tool_notes n JOIN tool_approvals a ON a.id = n.approval_id AND a.user_id = n.user_id WHERE ${ASKER}${still ? ` AND ${STILL}` : ''} AND n.key::text = p_key AND ${slack ? `(${APP} OR ${SLACK})` : APP} AND NOT ${NOTE_MAIL}) THEN RETURN; END IF;
${slack ? WORKS : ''}  RETURN QUERY UPDATE tool_approvals a SET status = CASE WHEN p_yes THEN 'approved' ELSE 'declined' END, decided_at = now()
    WHERE a.id = p_approval AND a.user_id = p_user AND a.status = 'pending' AND a.expires_at > clock_timestamp()
      AND EXISTS (SELECT 1 FROM owner_dms d WHERE d.user_id = a.user_id AND d.surface = a.card_surface AND d.workspace_id = a.card_workspace
        AND d.external_user_id = a.card_actor AND d.channel_id = a.card_ref->>'channelId' AND d.verif = a.card_dm)
    RETURNING a.status, NULL::text, true;
  IF FOUND THEN RETURN; END IF;
  RETURN QUERY SELECT CASE WHEN a.status = 'approved' AND a.expires_at < now() THEN 'expired' ELSE a.status END, a.outcome, false FROM tool_approvals a WHERE a.id = p_approval AND a.user_id = p_user;
END
$f$;
`;

/**
 * Was it asked in a channel, by the one who owns it, through an app that can still be used there? a: the request; r: its run. Through a bot's own Slack app: only while that app is as it was
 * and answers in channels.
 */
export const IN_CHANNEL = `r.reply_to->>'channelId' IS NOT NULL AND r.reply_to->'private' IS DISTINCT FROM 'true'::jsonb
      AND EXISTS (SELECT 1 FROM identities i WHERE i.user_id = a.user_id AND i.surface = r.reply_to->>'surface' AND i.workspace_id = coalesce(r.reply_to->>'workspaceId', '') AND i.external_user_id = r.reply_to->>'externalUserId')
      AND (coalesce(r.reply_to->>'via', '') NOT LIKE 'slack:%' OR EXISTS (SELECT 1 FROM bot_slack_apps s WHERE s.bot_id = a.bot_id AND s.user_id = a.user_id AND 'slack:' || s.app_id = r.reply_to->>'via' AND s.version::text = r.reply_to->>'gen' AND s.status = 'ok' AND s.channels))`;
/** Of note n for a bot b (SQL for its id): it goes through an app of the bot's own whose buttons never reached us yet. */
export const unsureSql = (b) => `n.place->>'via' IS NOT NULL AND NOT EXISTS (SELECT 1 FROM bot_slack_apps s WHERE s.bot_id = ${b} AND s.buttons_app = s.app_id)`;

export const TOOL_NOTES_ROUTINES = Object.freeze(['tool_note_open(uuid, uuid, text, text, text, text, integer)', 'tool_note_press(uuid, uuid, boolean, text, text, text, text, text, integer)']);

/** Migration 0087. */
export const toolNotesSql = () => `-- The note in the channel somebody asked in, for a request of theirs that waits (tool_approvals). One for each, tried once.
CREATE TABLE tool_notes (
  approval_id uuid PRIMARY KEY, -- no reference: a request goes with its tool or its bot, and the note still has to be changed then
  user_id     uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  place       jsonb NOT NULL, -- where they asked (runs.reply_to)
  key         uuid NOT NULL DEFAULT gen_random_uuid(), -- on the buttons of the private card alone: who has it was shown what it is about
  ref         jsonb, -- the note, once it is out
  closed_at   timestamptz
);
CREATE INDEX tool_notes_user_idx ON tool_notes (user_id);
CREATE INDEX tool_notes_open_idx ON tool_notes (created_at) WHERE ref IS NOT NULL AND closed_at IS NULL;

DO $rights$
BEGIN
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I.tool_notes TO archie_worker', current_schema());
END
$rights$;

${openSql()}${pressSql({ slack: false })}${routineGrantsSql(TOOL_NOTES_ROUTINES)}`;

/** A note that is still out keeps its button, which does nothing then. It says nothing about the request. */
export const toolNotesUndoSql = () => `DROP FUNCTION tool_note_press(uuid, uuid, boolean, text, text, text, text, text, integer);
DROP FUNCTION tool_note_open(uuid, uuid, text, text, text, text, integer);
DROP TABLE tool_notes;
`;

/**
 * Migration 0088: in Slack the card itself can be shown to one person in a channel, so no note goes out there: its buttons carry the key at once, and nothing is opened (tool_note_open).
 * buttons_app: the app whose buttons have reached us. Slack tells nobody whether an app has Interactivity on, and a bot's own app may have been made without.
 */
export const slackNotesSql = () => `ALTER TABLE bot_slack_apps ADD COLUMN buttons_app text;

${pressSql({ slack: true })}${routineGrantsSql([TOOL_NOTES_ROUTINES[1]])}`;
export const slackNotesUndoSql = () => `${pressSql({ slack: false }).replace('CREATE FUNCTION', 'CREATE OR REPLACE FUNCTION')}${routineGrantsSql([TOOL_NOTES_ROUTINES[1]])}
ALTER TABLE bot_slack_apps DROP COLUMN buttons_app;
`;
