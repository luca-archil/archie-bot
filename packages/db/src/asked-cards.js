import { ASKED_PRACTICE_ROUTINES, practicePressSql } from './asked-practice.js';
import { askedCopiesPressSql, askedFewRulesSql } from './asked-wakes.js';
import { routineGrantsSql } from './runtime.js';

// A schedule, task, watch, rule or setting that waits for its owner's Allow is asked in every direct message of theirs, as a tool's request is (tool-cards.js), and the
// first answer counts. asked_changes keeps the card that counts; the others are here, and one that is answered changes places with it first (asked_card_here).

/**
 * A change (SQL for them) that looks for the owner's new mail: whom it is from, or a word in it. Like all that may say something of their mail, it is asked in one place alone. Nothing
 * else on these cards can: they have the owner's own words and what is saved already, never what the bot read or wrote (apps/worker/src/asked-wakes.js).
 */
export const asksOfMail = (changes) => `(jsonb_path_exists(${changes}, '$.add[*].spec ? (@.what == "mail")') OR jsonb_path_exists(${changes}, '$.cancel[*].spec ? (@.what == "mail")'))`;

/** Migration 0091. */
export const askedCardsSql = () => `-- The other cards for a change that waits for its owner (asked_changes), one for each direct message of theirs. ref: null until it is out.
CREATE TABLE asked_cards (
  asked_id     uuid NOT NULL, -- no reference: a change goes with its bot or its run, and the card can still be there then
  user_id      uuid REFERENCES users (id) ON DELETE SET NULL, -- an account that is deleted: its cards still have to come off, and only this row says where they are
  created_at   timestamptz NOT NULL DEFAULT now(),
  surface      text NOT NULL,
  workspace_id text NOT NULL,
  actor        text NOT NULL,
  dm           uuid NOT NULL, -- the exact DM verification it goes through (owner_dms)
  ref          jsonb,
  tries        integer NOT NULL DEFAULT 1, -- 0: so far only the first card was tried here, the one that counts
  after        timestamptz NOT NULL,
  closed_at    timestamptz,
  close_after  timestamptz NOT NULL DEFAULT now(), -- taking a card off that failed is tried again then
  -- Where what was asked may still show, as in tool_cards: each try with its place, also of the first card (first), and the card itself (ref) once that is known. One goes only when it is sure that nothing shows there.
  showing      jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(showing) = 'array'),
  PRIMARY KEY (asked_id, surface, workspace_id)
);
CREATE INDEX asked_cards_user_idx ON asked_cards (user_id);

DO $rights$
BEGIN
  EXECUTE format('GRANT SELECT ON %I.asked_cards TO archie_web', current_schema());
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I.asked_cards TO archie_worker', current_schema());
END
$rights$;

-- Makes the card somebody answers on the one that counts, while the change waits and that card is in a direct message that is still its owner's. The two change places, so
-- none is lost. Nothing for any other card. Whoever calls this has the owner locked already, and the change stays locked until they are done.
CREATE FUNCTION asked_card_here(p_user uuid, p_id uuid, p_surface text, p_workspace text, p_actor text, p_channel text, p_message text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE was asked_changes; here asked_cards; tried jsonb;
BEGIN
  SELECT a.* INTO was FROM asked_changes a WHERE a.id = p_id AND a.user_id = p_user AND a.status = 'pending' AND a.card_ref IS NOT NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT c.* INTO here FROM asked_cards c
    JOIN owner_dms d ON d.user_id = p_user AND d.surface = c.surface AND d.workspace_id = c.workspace_id AND d.external_user_id = c.actor AND d.channel_id = c.ref->>'channelId' AND d.verif = c.dm
    WHERE c.asked_id = p_id AND c.surface = p_surface AND c.workspace_id = p_workspace AND c.actor = p_actor AND c.ref->>'channelId' = p_channel AND c.ref->>'messageId' = p_message
    FOR UPDATE OF c;
  IF NOT FOUND THEN RETURN; END IF;
  -- What the tries of the first card left at the place the other one goes to.
  DELETE FROM asked_cards c WHERE c.asked_id = p_id AND c.surface = was.card_surface AND c.workspace_id = was.card_workspace AND (c.surface, c.workspace_id) <> (here.surface, here.workspace_id)
    RETURNING c.showing INTO tried;
  here.showing := here.showing || coalesce(tried, '[]');
  UPDATE asked_cards c SET surface = was.card_surface, workspace_id = was.card_workspace, actor = was.card_actor, dm = was.card_dm, ref = was.card_ref,
      showing = here.showing || CASE WHEN here.showing @> jsonb_build_array(jsonb_build_object('surface', was.card_surface, 'workspaceId', was.card_workspace, 'messageId', was.card_ref->>'messageId')) THEN '[]'
        ELSE jsonb_build_array(jsonb_build_object('surface', was.card_surface, 'workspaceId', was.card_workspace, 'actor', was.card_actor, 'channelId', was.card_ref->>'channelId',
          'messageId', was.card_ref->>'messageId', 'ref', was.card_ref)) END
    WHERE c.asked_id = here.asked_id AND c.surface = here.surface AND c.workspace_id = here.workspace_id;
  UPDATE asked_changes a SET card_surface = here.surface, card_workspace = here.workspace_id, card_actor = here.actor, card_dm = here.dm, card_ref = here.ref WHERE a.id = was.id;
END
$f$;

-- Allow and Decline, and Try it now, on any of the cards. Nothing else about them changes.
${askedCopiesPressSql()}
${practicePressSql({ copies: true, replace: true })}
${routineGrantsSql(['asked_card_here(uuid, uuid, text, text, text, text, text)', ...ASKED_PRACTICE_ROUTINES])}`;

export const askedCardsUndoSql = () => `-- Only these rows say where the other cards are, and the version before knows nothing of them: their buttons, and what was asked, would stay there for good.
-- So this refuses while one may still show (showing). The worker takes them off once their change is answered or ran out of time, which is an hour at most: try again then.
-- What stays is what nobody knows: a card whose sending got no answer, or in a service that is switched off. showing says which direct messages: look in each one of them,
-- delete what is there, and only then: UPDATE asked_cards SET showing = '[]' WHERE asked_id = ...
LOCK TABLE asked_cards IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM asked_cards WHERE showing <> '[]') THEN
    RAISE EXCEPTION 'cards that ask may still be open; let the worker close them first (see asked_cards.down.sql)';
  END IF;
END $$;
-- Each change keeps the one card that counts.
${askedFewRulesSql()}
${practicePressSql({ replace: true })}
${routineGrantsSql(ASKED_PRACTICE_ROUTINES)}
DROP FUNCTION asked_card_here(uuid, uuid, text, text, text, text, text);
DROP TABLE asked_cards;
`;
