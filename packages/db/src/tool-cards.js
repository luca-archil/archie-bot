import { EDIT_APPROVALS_ROUTINES, editRoutinesSql } from './edit-approvals.js';
import { MAY_STAND_ROUTINES, mayStandSql } from './standing-approvals.js';
import { routineGrantsSql, toolApprovalPressSql } from './runtime.js';

// A request that waits for its owner is asked in every direct message of theirs, and the first answer is the one that counts. tool_approvals keeps one card, the
// one that counts: the first that went out, and then the one that was answered. The others are here. An answer on one of these first makes that one the
// card that counts (tool_card_here), in the same step, so everything that asks whether the answer came from its owner's own direct message goes on looking at that one.

const PRESS = 'tool_approval_press(uuid, uuid, boolean, text, text, text, text, text)';
const REPLACED = [PRESS, ...EDIT_APPROVALS_ROUTINES, ...MAY_STAND_ROUTINES];
const routines = (copies) => `${toolApprovalPressSql({ copies, replace: true })}
${editRoutinesSql({ copies, replace: true })}
${mayStandSql({ copies, replace: true })}`;

/** Migration 0085. */
export const toolCardsSql = () => `-- The other cards for a request that waits for its owner (tool_approvals), one for each direct message of theirs. ref: null until it is out.
CREATE TABLE tool_cards (
  approval_id  uuid NOT NULL REFERENCES tool_approvals (id) ON DELETE CASCADE,
  surface      text NOT NULL,
  workspace_id text NOT NULL,
  actor        text NOT NULL,
  dm           uuid NOT NULL, -- the exact DM verification it goes through (owner_dms)
  ref          jsonb,
  tries        integer NOT NULL DEFAULT 1,
  after        timestamptz NOT NULL,
  closed_at    timestamptz,
  showing      integer NOT NULL DEFAULT 1 CHECK (showing >= 0), -- how many tries to send it may still show what was asked: one less only when it is sure that nothing does
  PRIMARY KEY (approval_id, surface, workspace_id)
);
CREATE INDEX tool_cards_open_idx ON tool_cards (approval_id) WHERE ref IS NOT NULL AND closed_at IS NULL;

DO $rights$
BEGIN
  EXECUTE format('GRANT SELECT ON %I.tool_cards TO archie_web', current_schema());
  EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I.tool_cards TO archie_worker', current_schema());
END
$rights$;

-- Every bot that ever had a folder: what was in there can be in its conversations and notes long after it was taken out, or the folder deleted. So what may have
-- words of its owner's mail (knowsMailSql in packages/connectors/src/relay/grants.js) is asked here, not in shared_folder_bots, where the row goes.
CREATE TABLE folder_bots_ever (
  folder_id uuid NOT NULL, -- or, for before this was kept, the person's id: see below
  bot_id    uuid NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
  PRIMARY KEY (bot_id, folder_id)
);
CREATE INDEX folder_bots_ever_folder_idx ON folder_bots_ever (folder_id);
CREATE FUNCTION folder_bots_keep() RETURNS trigger LANGUAGE plpgsql AS $f$
BEGIN
  INSERT INTO folder_bots_ever (folder_id, bot_id) VALUES (NEW.folder_id, NEW.bot_id) ON CONFLICT DO NOTHING;
  RETURN NULL;
END
$f$;
CREATE TRIGGER shared_folder_bots_keep AFTER INSERT ON shared_folder_bots FOR EACH ROW EXECUTE FUNCTION folder_bots_keep();
-- Who was taken out of a folder before now isn't known. So each bot somebody has now counts as having had all their folders, also those that are gone.
INSERT INTO folder_bots_ever (folder_id, bot_id) SELECT b.user_id, b.id FROM bots b JOIN users u ON u.id = b.user_id WHERE u.shared_disk_id IS NOT NULL
  OR EXISTS (SELECT 1 FROM shared_folders f WHERE f.user_id = b.user_id);
INSERT INTO folder_bots_ever (folder_id, bot_id) SELECT f.id, b.id FROM shared_folders f JOIN bots b ON b.user_id = f.user_id;
-- And what a run read of somebody's mail is known since 0076 (had_mail); no version that could read Gmail was older than 0071. What ran
-- between the two isn't known, however short that was: each run that was there in that time counts as one that read mail. One that was over before 0071 can't have. The
-- two minutes: the version before goes on for up to half a minute after the new one has started.
UPDATE runs SET had_mail = true FROM schema_migrations gmail, schema_migrations mark
  WHERE gmail.version = '0071' AND mark.version = '0076' AND runs.created_at < mark.applied_at + interval '2 minutes'
    AND (runs.finished_at IS NULL OR runs.finished_at >= gmail.applied_at) AND NOT runs.had_mail;

DO $rights$
BEGIN
  EXECUTE format('GRANT SELECT, INSERT ON %I.folder_bots_ever TO archie_web', current_schema());
  EXECUTE format('GRANT SELECT ON %I.folder_bots_ever TO archie_worker', current_schema());
END
$rights$;

-- Makes the card somebody answers on the one that counts, while the request waits and that card is in a direct message that is still its owner's. The two change
-- places, so none is lost. Nothing for any other card. The request stays locked until whoever called this is done: of two answers at once the second finds it decided.
CREATE FUNCTION tool_card_here(p_user uuid, p_approval uuid, p_surface text, p_workspace text, p_actor text, p_channel text, p_message text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE was tool_approvals; here tool_cards;
BEGIN
  SELECT a.* INTO was FROM tool_approvals a WHERE a.id = p_approval AND a.user_id = p_user AND a.status = 'pending' AND a.card_ref IS NOT NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT c.* INTO here FROM tool_cards c
    JOIN owner_dms d ON d.user_id = p_user AND d.surface = c.surface AND d.workspace_id = c.workspace_id AND d.external_user_id = c.actor AND d.channel_id = c.ref->>'channelId' AND d.verif = c.dm
    WHERE c.approval_id = p_approval AND c.surface = p_surface AND c.workspace_id = p_workspace AND c.actor = p_actor
      AND ((p_channel IS NULL AND p_message IS NULL) OR (c.ref->>'channelId' = p_channel AND c.ref->>'messageId' = p_message))
    FOR UPDATE OF c;
  IF NOT FOUND THEN RETURN; END IF;
  UPDATE tool_cards c SET surface = was.card_surface, workspace_id = was.card_workspace, actor = was.card_actor, dm = was.card_dm, ref = was.card_ref
    WHERE c.approval_id = here.approval_id AND c.surface = here.surface AND c.workspace_id = here.workspace_id;
  UPDATE tool_approvals a SET card_surface = here.surface, card_workspace = here.workspace_id, card_actor = here.actor, card_dm = here.dm, card_ref = here.ref WHERE a.id = was.id;
END
$f$;

${routines(true)}
${routineGrantsSql(['tool_card_here(uuid, uuid, text, text, text, text, text)', ...REPLACED])}`;

export const toolCardsUndoSql = () => `-- Only these rows say where the other cards are, and the version before knows nothing of them: their buttons, and what was asked, would stay there for good.
-- So this refuses while one may still show (showing). The worker takes them off once their request is over: stop new requests (the relay), and try again then.
-- What stays is what nobody knows: a card whose sending got no answer, or in a service that is switched off or doesn't let it be changed. Those rows are kept, also
-- after the week a request is. Look in those direct messages, delete what is there, and only then: UPDATE tool_cards SET showing = 0 WHERE approval_id = ...
LOCK TABLE tool_cards IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM tool_cards WHERE showing > 0) THEN
    RAISE EXCEPTION 'approval cards may still be open; let the worker close them first (see tool_cards.down.sql)';
  END IF;
END $$;
-- Each request keeps the one card that counts.
${routines(false)}
${routineGrantsSql(REPLACED)}
DROP FUNCTION tool_card_here(uuid, uuid, text, text, text, text, text);
DROP TABLE tool_cards;
DROP TRIGGER shared_folder_bots_keep ON shared_folder_bots;
DROP FUNCTION folder_bots_keep();
DROP TABLE folder_bots_ever;
`;
