import { asksOfMail } from './asked-cards.js';
import { routineGrantsSql } from './runtime.js';
import { APP, askerSql, pressBeginsSql, SLACK, WORKS } from './tool-notes.js';

// An owner who asks for a schedule, a task or a watch in a channel can answer the card right there too, without the others seeing what it is about: as for a tool's request
// (tool-notes.js). The cards in their direct messages stay as they are, and the answer here counts for the same change, so the first one is the only one.

// Through a bot's own app: also the one it was asked through, and not only the one there is now. With a new token it is another one. And not in a channel its owner made the bot
// silent in since (quiet_there, 0090). The cards elsewhere stay.
const ASKER = `${askerSql('asked_id', 'p_id')} AND (p_via IS NULL OR n.place->>'gen' = p_gen::text) AND NOT quiet_there(n.place)`;
const NOTES = `asked_notes n JOIN asked_changes a ON a.id = n.asked_id AND a.user_id = n.user_id`;
export const ASKED_NOTES_ROUTINES = Object.freeze(['asked_note_open(uuid, uuid, text, text, text, text, integer)', 'asked_note_press(uuid, uuid, boolean, text, text, text, text, text, integer)']);

/** Migration 0092. */
export const askedNotesSql = () => `-- The note in the channel an owner asked in, for a change that waits for their Allow (asked_changes). One for each, tried once.
CREATE TABLE asked_notes (
  asked_id   uuid PRIMARY KEY, -- no reference: a change goes with its bot or its run, and the note still has to be changed then
  user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  place      jsonb NOT NULL, -- where they asked (runs.reply_to)
  key        uuid NOT NULL DEFAULT gen_random_uuid(), -- on the buttons of the private card alone: who has it was shown what it is about
  ref        jsonb, -- the note, once it is out. In Slack there is none: the card itself is shown to them alone at once
  closed_at  timestamptz
);
CREATE INDEX asked_notes_user_idx ON asked_notes (user_id);
CREATE INDEX asked_notes_open_idx ON asked_notes (created_at) WHERE ref IS NOT NULL AND closed_at IS NULL;

DO $rights$
BEGIN
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I.asked_notes TO archie_worker', current_schema());
END
$rights$;

-- What the private card says, for the one who asked and nobody else (no row). key: only while it can still be answered.
CREATE FUNCTION asked_note_open(p_user uuid, p_id uuid, p_surface text, p_workspace text, p_actor text, p_via text, p_gen integer)
RETURNS TABLE (status text, says text, bot text, places jsonb, key uuid) LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT CASE WHEN a.status = 'pending' AND a.expires_at <= now() THEN 'expired' ELSE a.status END, a.says, (SELECT b.name FROM bots b WHERE b.id = a.bot_id),
      jsonb_path_query_array(a.changes, '$.add[*].spec.to') || jsonb_path_query_array(a.changes, '$.cancel[*].spec.to'), CASE WHEN a.status = 'pending' AND a.expires_at > now() THEN n.key END
    FROM ${NOTES} WHERE ${ASKER} AND ${APP} AND NOT ${asksOfMail('a.changes')};
$f$;

-- The answer on that private card. p_key: only its own buttons have it. It counts as a press on a card in a direct message that is still its owner's, the one that counts if it can be:
-- asked_changes_press does all the rest, once. No row for anybody else.
CREATE FUNCTION asked_note_press(p_user uuid, p_id uuid, p_yes boolean, p_surface text, p_workspace text, p_actor text, p_key text, p_via text, p_gen integer)
RETURNS TABLE (status text, says text, bot text) LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE card record;
BEGIN
${pressBeginsSql({ lock: 'FOR NO KEY UPDATE' })}  -- The bot it was asked through, as the page takes it to make it silent in a channel: that comes before all of this or after it.
  PERFORM 1 FROM bots b WHERE b.user_id = p_user AND b.id = (SELECT (n.place->>'botId')::uuid FROM asked_notes n WHERE n.asked_id = p_id AND n.user_id = p_user) FOR NO KEY UPDATE;
  -- After its owner, as asked_changes_press takes them: nobody else answers, and no cards change places, until this is done.
  PERFORM 1 FROM asked_changes a WHERE a.id = p_id AND a.user_id = p_user FOR UPDATE;
  SELECT c.* INTO card FROM ${NOTES} CROSS JOIN LATERAL (
      SELECT 1 AS place, a.card_surface AS surface, a.card_workspace AS workspace, a.card_actor AS actor, a.card_dm AS dm, a.card_ref AS ref
      UNION ALL SELECT 2, o.surface, o.workspace_id, o.actor, o.dm, o.ref FROM asked_cards o WHERE o.asked_id = a.id) c
    JOIN owner_dms d ON d.user_id = a.user_id AND d.surface = c.surface AND d.workspace_id = c.workspace AND d.external_user_id = c.actor AND d.channel_id = c.ref->>'channelId' AND d.verif = c.dm
    WHERE ${ASKER} AND n.key::text = p_key AND (${APP} OR ${SLACK}) AND NOT ${asksOfMail('a.changes')} ORDER BY c.place LIMIT 1;
  IF NOT FOUND THEN RETURN; END IF;
${WORKS}  RETURN QUERY SELECT p.status, p.says, p.bot FROM asked_changes_press(p_user, p_id, p_yes, card.surface, card.workspace, card.actor, card.ref->>'channelId', card.ref->>'messageId') p;
END
$f$;
${routineGrantsSql(ASKED_NOTES_ROUTINES)}`;

/** A note that is still out keeps its button, which does nothing then. It says nothing about the change. */
export const askedNotesUndoSql = () => `DROP FUNCTION asked_note_press(uuid, uuid, boolean, text, text, text, text, text, integer);
DROP FUNCTION asked_note_open(uuid, uuid, text, text, text, text, integer);
DROP TABLE asked_notes;
`;
