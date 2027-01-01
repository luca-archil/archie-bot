// The owner asks a bot in chat to set or cancel a schedule, a task or a watch (apps/worker/src/asked-wakes.js). The worker only puts the exact
// changes on record, and only for a run that the owner's own message started. Nothing of it is done before the owner presses Allow on the card in
// their direct message: that press, which the gateway passes on, does all of it at once, from what is on record.
// Its migration is built from this text, and a test keeps them equal.
// Settings go first, through the routines the owner's page uses, for the installation (gen) the card was about. One that isn't any more as it was when
// the card was written, an app that was replaced, or a switch that can't be turned on undoes those done before it, and nothing else is done.
const SETTINGS = `    IF came = 'done' THEN
      BEGIN
        FOR c IN SELECT * FROM jsonb_array_elements(a.changes->'settings') LOOP
          was := NULL; n := 0;
          IF c->>'app' = 'slack' THEN
            SELECT to_jsonb(s)->>(c->>'name') INTO was FROM bot_slack_apps s WHERE s.bot_id = a.bot_id AND s.user_id = a.user_id AND s.version = (c->>'gen')::int FOR UPDATE;
          ELSIF c->>'app' = 'discord' THEN
            SELECT to_jsonb(s)->>(c->>'name') INTO was FROM bot_discord_apps s WHERE s.bot_id = a.bot_id AND s.user_id = a.user_id AND s.version = (c->>'gen')::int FOR UPDATE;
          ELSIF c->>'name' IN ('personality', 'instructions') THEN
            SELECT CASE c->>'name' WHEN 'personality' THEN b.personality ELSE b.job END INTO was FROM bots b WHERE b.id = a.bot_id FOR UPDATE;
          ELSE
            SELECT CASE c->>'name' WHEN 'read_channels' THEN b.read_channels WHEN 'web_search' THEN 'web_search' = ANY (b.guest_tools) END::text INTO was FROM bots b WHERE b.id = a.bot_id FOR UPDATE;
          END IF;
          IF was IS NOT DISTINCT FROM c->>'was' THEN
            CASE concat_ws(' ', c->>'app', c->>'name')
              -- Off, it takes the other two with it. The card named those that were on, and they are off by now: one that is still on was turned on since.
              WHEN 'slack channels' THEN IF (c->>'to')::boolean OR NOT EXISTS (SELECT 1 FROM bot_slack_apps s WHERE s.bot_id = a.bot_id AND (s.guests OR s.joins)) THEN
                n := slack_app_channels(a.user_id, a.bot_id, (c->>'gen')::int, (c->>'to')::boolean); END IF;
              WHEN 'slack guests' THEN n := slack_app_guests(a.user_id, a.bot_id, (c->>'gen')::int, (c->>'to')::boolean);
              WHEN 'slack joins' THEN n := slack_app_joins(a.user_id, a.bot_id, (c->>'gen')::int, (c->>'to')::boolean);
              WHEN 'slack guests_level' THEN n := slack_app_level(a.user_id, a.bot_id, (c->>'gen')::int, 'guests', c->>'to');
              WHEN 'slack joins_level' THEN n := slack_app_level(a.user_id, a.bot_id, (c->>'gen')::int, 'joins', c->>'to');
              WHEN 'discord guests' THEN n := discord_app_guests(a.user_id, a.bot_id, (c->>'gen')::int, (c->>'to')::boolean);
              WHEN 'discord joins' THEN n := discord_app_joins(a.user_id, a.bot_id, (c->>'gen')::int, (c->>'to')::boolean);
              WHEN 'discord guests_level' THEN n := discord_app_level(a.user_id, a.bot_id, (c->>'gen')::int, 'guests', c->>'to');
              WHEN 'discord joins_level' THEN n := discord_app_level(a.user_id, a.bot_id, (c->>'gen')::int, 'joins', c->>'to');
              WHEN 'read_channels' THEN UPDATE bots SET read_channels = (c->>'to')::boolean WHERE id = a.bot_id; n := 1;
              WHEN 'web_search' THEN UPDATE bots SET guest_tools_rev = guest_tools_rev + ('web_search' = ANY (guest_tools) AND NOT (c->>'to')::boolean)::int,
                guest_tools = array_remove(guest_tools, 'web_search') || CASE WHEN (c->>'to')::boolean THEN ARRAY['web_search'] ELSE '{}' END WHERE id = a.bot_id; n := 1;
              WHEN 'personality' THEN UPDATE bots SET personality = c->>'to' WHERE id = a.bot_id; n := 1;
              WHEN 'instructions' THEN UPDATE bots SET job = c->>'to' WHERE id = a.bot_id; n := 1;
            END CASE;
            -- Its file is written by a job, which also tells the owner when it is done. It gets no text: what is saved by then is what counts.
            IF n = 1 AND c->>'name' IN ('personality', 'instructions') THEN
              INSERT INTO chores (user_id, kind, args, tell) SELECT a.user_id, 'edit_bot', jsonb_build_object('name', b.name, 'field', c->>'name', 'saved', b.id),
                jsonb_build_object('surface', a.card_surface, 'workspaceId', a.card_workspace, 'externalUserId', a.card_actor) FROM bots b WHERE b.id = a.bot_id;
            END IF;
          END IF;
          IF n IS DISTINCT FROM 1 THEN RAISE EXCEPTION USING ERRCODE = 'AR409', MESSAGE = 'changed since'; END IF;
        END LOOP;
      EXCEPTION WHEN SQLSTATE 'AR409' THEN came := 'stale';
      END;
    END IF;
`;

// With the bot's name and greeting. A name was looked at next to those of the owner's other bots ('others'): one that is new among them since might be the same.
const swap = (text, pairs) => pairs.reduce((all, [from, to]) => { if (!all.includes(from)) throw new Error('the press has changed'); return all.replace(from, () => to); }, text);
/** One name of an owner's bots is changed at a time, until the transaction ends: two at once wouldn't see each other's. Taken before any row of bots. user: SQL for the owner's id */
export const botNamesLock = (user) => `pg_advisory_xact_lock(hashtextextended('bot_names:' || ${user}::text, 0))`;
const PERSONA = swap(SETTINGS, [
  ["    IF came = 'done' THEN\n", `    IF came = 'done' THEN
      IF a.changes->'settings' @> '[{"name": "name"}]' THEN PERFORM ${botNamesLock('a.user_id')}; END IF;
`],
  ["ELSIF c->>'name' IN ('personality', 'instructions') THEN", "ELSIF c->>'name' IN ('personality', 'instructions', 'name', 'greeting') THEN"],
  ["WHEN 'personality' THEN b.personality ELSE b.job END", "WHEN 'personality' THEN b.personality WHEN 'name' THEN b.display_name WHEN 'greeting' THEN b.greeting ELSE b.job END"],
  ["            END CASE;", `              WHEN 'greeting' THEN UPDATE bots SET greeting = c->>'to' WHERE id = a.bot_id; n := 1;
              WHEN 'name' THEN IF NOT EXISTS (SELECT 1 FROM bots o WHERE o.user_id = a.user_id AND o.id <> a.bot_id AND o.deleted_at IS NULL
                AND (c->'others' @> to_jsonb(array_remove(ARRAY[o.name, o.display_name], NULL))) IS NOT TRUE) THEN
                UPDATE bots SET display_name = c->>'to' WHERE id = a.bot_id; n := 1; END IF;
            END CASE;`],
  ["IF n = 1 AND c->>'name' IN ('personality', 'instructions') THEN", "IF n = 1 AND c->>'name' IN ('personality', 'instructions', 'name', 'greeting') THEN"],
]);

const OWNER_FIRST = `  -- The owner first and then the card, as Try it now does and as an account's deletion takes them: the other way round two could wait for each other.
  PERFORM 1 FROM users u WHERE u.id = p_user FOR NO KEY UPDATE;
`;
/** At most so many looks for something new in a tool for one bot (EVENTS_PER_BOT in packages/triggers/src/events.js). */
export const LOOKS_PER_BOT = 5;
/** And so many rules (RULES_PER_BOT in packages/triggers/src/rules.js). */
export const RULES_KEPT = 10;
const few = (kind, most) => `      ok := ok AND (NOT a.changes->'add' @> '[{"kind": "${kind}"}]' OR ${most} >= (SELECT count(*) FROM triggers t WHERE t.bot_id = a.bot_id AND t.kind = '${kind}')
        + (SELECT count(*) FROM jsonb_array_elements(a.changes->'add') e WHERE e->>'kind' = '${kind}')
        - (SELECT count(DISTINCT e->>'id') FROM jsonb_array_elements(a.changes->'cancel') e WHERE e->>'kind' = '${kind}'));
`;
const FEW_LOOKS = `      -- The count was right when the card was made, but another one may have been allowed since. No two are at once: the owner is locked.
${few('event', LOOKS_PER_BOT)}`;
/**
 * Takes the change a press is about into a, when it came from its owner, on the card that counts. copies: since migration 0091 there is one in each of their direct messages. The one
 * they answer on is made the one that counts first; once it is over, each of the others says so as well.
 */
export const askedCardSql = (copies = false) => (copies ? `  PERFORM asked_card_here(p_user, p_id, p_surface, p_workspace, p_actor, p_channel, p_message);
  SELECT * INTO a FROM asked_changes x WHERE x.id = p_id AND x.user_id = p_user
      AND (x.card_surface = p_surface AND x.card_workspace = p_workspace AND x.card_actor = p_actor AND x.card_ref->>'channelId' = p_channel AND x.card_ref->>'messageId' = p_message
        AND EXISTS (SELECT 1 FROM owner_dms d WHERE d.user_id = x.user_id AND d.surface = x.card_surface AND d.workspace_id = x.card_workspace
          AND d.external_user_id = x.card_actor AND d.channel_id = x.card_ref->>'channelId' AND d.verif = x.card_dm)
      OR x.status <> 'pending' AND EXISTS (SELECT 1 FROM asked_cards c JOIN owner_dms d ON d.user_id = x.user_id AND d.surface = c.surface AND d.workspace_id = c.workspace_id
          AND d.external_user_id = c.actor AND d.channel_id = c.ref->>'channelId' AND d.verif = c.dm
        WHERE c.asked_id = x.id AND c.surface = p_surface AND c.workspace_id = p_workspace AND c.actor = p_actor AND c.ref->>'channelId' = p_channel AND c.ref->>'messageId' = p_message))
    FOR UPDATE;
` : `  SELECT * INTO a FROM asked_changes x WHERE x.id = p_id AND x.user_id = p_user
      AND x.card_surface = p_surface AND x.card_workspace = p_workspace AND x.card_actor = p_actor AND x.card_ref->>'channelId' = p_channel AND x.card_ref->>'messageId' = p_message
      AND EXISTS (SELECT 1 FROM owner_dms d WHERE d.user_id = x.user_id AND d.surface = x.card_surface AND d.workspace_id = x.card_workspace
        AND d.external_user_id = x.card_actor AND d.channel_id = x.card_ref->>'channelId' AND d.verif = x.card_dm)
    FOR UPDATE;
`);
const pressSql = ({ settings = '', first = '', few = '', copies = false } = {}) => `${settings ? 'CREATE OR REPLACE' : 'CREATE'} FUNCTION asked_changes_press(p_user uuid, p_id uuid, p_yes boolean, p_surface text, p_workspace text, p_actor text, p_channel text, p_message text)
RETURNS TABLE (status text, says text, bot text) LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE a record; c jsonb; came text; ok boolean;${settings ? ' was text; n int;' : ''}
BEGIN
${first}${askedCardSql(copies)}  IF NOT FOUND THEN RETURN; END IF;
  came := a.status;
  IF came = 'pending' THEN
    IF a.expires_at <= ${copies ? 'clock_timestamp()' : 'now()'} THEN came := 'expired';${copies ? ' -- the time it is now: now() is when the press began, and it may have waited for the locks' : ''}
    ELSIF p_yes IS NOT TRUE THEN came := 'declined';
    ELSE
      ok := EXISTS (SELECT 1 FROM bots b JOIN users u ON u.id = b.user_id AND u.deleting_at IS NULL WHERE b.id = a.bot_id AND b.user_id = a.user_id AND b.deleted_at IS NULL);
      FOR c IN SELECT * FROM jsonb_array_elements(a.changes->'cancel') LOOP
        PERFORM 1 FROM triggers t WHERE t.id = (c->>'id')::uuid AND t.bot_id = a.bot_id AND t.kind = c->>'kind' AND t.spec = c->'spec' FOR UPDATE;
        ok := ok AND FOUND;
      END LOOP;
${few}      came := CASE WHEN ok THEN 'done' ELSE 'stale' END;
    END IF;
${settings}    IF came = 'done' THEN
      IF a.changes->>'zone' IS NOT NULL THEN
        UPDATE users SET time_zone = a.changes->>'zone' WHERE id = a.user_id;
        -- What goes by the clock follows. Not where the next time has moved since: then it was just due.
        UPDATE triggers t SET next_run_at = (m->>'next')::timestamptz FROM jsonb_array_elements(a.changes->'moved') m, bots b
          WHERE t.id = (m->>'id')::uuid AND b.id = t.bot_id AND b.user_id = a.user_id AND t.enabled AND t.next_run_at = (m->>'was')::timestamptz;
      END IF;
      FOR c IN SELECT * FROM jsonb_array_elements(a.changes->'add') LOOP
        PERFORM change_wake_trigger(a.user_id, NULL, 'add', c->>'kind', a.bot_id, (c->>'next')::timestamptz, NULL, c->'spec', (c->>'created')::timestamptz);
      END LOOP;
      FOR c IN SELECT * FROM jsonb_array_elements(a.changes->'cancel') LOOP
        PERFORM change_wake_trigger(a.user_id, NULL, 'delete', c->>'kind', (c->>'id')::uuid, NULL, NULL, NULL, NULL);
      END LOOP;
    END IF;
    UPDATE asked_changes x SET status = came WHERE x.id = a.id;
  END IF;
  RETURN QUERY SELECT came, a.says, (SELECT b.name FROM bots b WHERE b.id = a.bot_id);
END
$f$;
`;

/** Migration 0043: Allow can change settings of the bot too. changes gets settings: [{ app: 'slack'|'discord'|null, gen, name, was, to }], all but gen as text, null for no personality. */
export function askedSettingsSql() {
  return `-- The owner can also ask their bot to change its settings (apps/worker/src/asked-settings.js). The press does those too, with the same Allow.
${pressSql({ settings: SETTINGS })}`;
}
// A routine that is replaced keeps its owner and who may call it, but not its search path: that is set again, as runtimeLayoutSql() does for all of them.
const PIN = `DO $pin$ BEGIN
  EXECUTE format('ALTER FUNCTION %I.asked_changes_press(uuid, uuid, boolean, text, text, text, text, text) SET search_path = pg_catalog, %I, pg_temp', current_schema(), current_schema());
END $pin$;
`;
/** Migration 0044: the bot's name and greeting too. A name's change also has others: the names of the owner's other bots it was looked at next to. */
export const askedPersonaSql = () => `-- The owner can also ask their bot to change its name and greeting. The press does those too, with the same Allow.\n${pressSql({ settings: PERSONA })}\n${PIN}`;
/** For migration 0073: the same press, which locks the owner before the card. */
export const askedOwnerFirstSql = () => `${pressSql({ settings: PERSONA, first: OWNER_FIRST })}\n${PIN}`;
/** For migration 0077: the same press, which counts the looks for something new again. Undoing it puts back askedOwnerFirstSql. */
export const askedFewLooksSql = () => `${pressSql({ settings: PERSONA, first: OWNER_FIRST, few: FEW_LOOKS })}\n${PIN}`;
/** For migration 0079: the same press, which counts the rules again as well. Undoing it puts back askedFewLooksSql. */
export const askedFewRulesSql = () => `${pressSql({ settings: PERSONA, first: OWNER_FIRST, few: `${FEW_LOOKS}${few('rule', RULES_KEPT)}` })}\n${PIN}`;
/** For migration 0091: the same press, on any of the cards. Undoing it puts back askedFewRulesSql. */
export const askedCopiesPressSql = () => `${pressSql({ settings: PERSONA, first: OWNER_FIRST, few: `${FEW_LOOKS}${few('rule', RULES_KEPT)}`, copies: true })}\n${PIN}`;
/** What undoing 0073 puts back: the press of 0044. */
export const askedOwnerFirstUndoSql = () => `${pressSql({ settings: PERSONA })}\n${PIN}`;
/** What undoing 0044 puts back: the press of 0043. */
export const askedPersonaUndoSql = () => `-- Allow no longer saves a name or a greeting, as 0043 made it. What was saved stays saved.\n${pressSql({ settings: SETTINGS })}\n${PIN}`;
/** What undoing 0043 puts back: the press of 0041. */
export const askedPressBeforeSettingsSql = () => pressSql().replace('CREATE FUNCTION', 'CREATE OR REPLACE FUNCTION');

export function askedWakesSql() {
  return `-- Changes a bot's owner asked for in chat, waiting for their Allow. changes and says are written once: the card shows says, and a press does changes.
-- changes: { zone, moved: [{ id, was, next }], add: [{ kind, spec, next, created }], cancel: [{ id, kind, spec }] }
CREATE TABLE asked_changes (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL,
  bot_id         uuid NOT NULL,
  run_id         uuid NOT NULL UNIQUE,   -- a run that is tried again asks once
  changes        jsonb NOT NULL,
  says           text NOT NULL,
  status         text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'declined', 'expired', 'stale')),
  created_at     timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz NOT NULL,
  card_after     timestamptz NOT NULL DEFAULT now(),
  card_tries     int NOT NULL DEFAULT 0,
  card_surface   text,
  card_workspace text,
  card_actor     text,           -- the exact person it was sent to; only that person's press counts
  card_dm        uuid,           -- the exact DM verification the card went through (owner_dms)
  card_ref       jsonb,          -- the DM message that was sent: only a press on that message counts
  card_closed_at timestamptz,    -- its buttons are gone
  FOREIGN KEY (run_id, user_id) REFERENCES runs (id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (bot_id, user_id) REFERENCES bots (id, user_id) ON DELETE CASCADE
);
CREATE INDEX asked_changes_user_idx ON asked_changes (user_id, status);

-- Put changes on record for the owner to allow. Only for a run that is being worked on now, for a message of the owner's to one of their bots: never
-- one that a schedule, a task or a watch started, and somebody else's message is no run at all (guest_messages). 'asked', 'no_dm' (no direct
-- message of theirs to send the card to), 'many' (five wait already), or null: not such a run.
CREATE FUNCTION asked_changes_propose(p_run uuid, p_claim uuid, p_changes jsonb, p_says text, p_wait_ms int) RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE o record;
BEGIN
  SELECT r.user_id, r.bot_id INTO o FROM runs r JOIN bots b ON b.id = r.bot_id AND b.user_id = r.user_id AND b.deleted_at IS NULL JOIN users u ON u.id = r.user_id AND u.deleting_at IS NULL
    WHERE r.id = p_run AND r.claim_id = p_claim AND r.status = 'running' AND r.lease_until > now()
      AND r.trigger_kind = 'message' AND r.trigger_id IS NULL AND r.reply_to IS NOT NULL FOR SHARE OF r;
  IF NOT FOUND OR p_changes IS NULL OR p_says IS NULL THEN RETURN NULL; END IF;
  IF EXISTS (SELECT 1 FROM asked_changes a WHERE a.run_id = p_run) THEN RETURN 'asked'; END IF;
  IF NOT EXISTS (SELECT 1 FROM owner_dms d WHERE d.user_id = o.user_id) THEN RETURN 'no_dm'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('asked_changes:' || o.user_id::text, 0));
  IF (SELECT count(*) FROM asked_changes a WHERE a.user_id = o.user_id AND a.status = 'pending' AND a.expires_at > now()) >= 5 THEN RETURN 'many'; END IF;
  IF p_changes->>'zone' IS NOT NULL THEN PERFORM now() AT TIME ZONE (p_changes->>'zone'); END IF; -- one PostgreSQL doesn't know is an error now, not at the press
  INSERT INTO asked_changes (user_id, bot_id, run_id, changes, says, expires_at) VALUES (o.user_id, o.bot_id, p_run, p_changes, p_says, now() + least(p_wait_ms, 86400000) * interval '1 millisecond');
  RETURN 'asked';
END
$f$;

-- A press on the card. It counts only from the owner, on the message, service, workspace and person the card was sent to, while that is still their
-- recorded direct message; no row for anybody else. Allow does everything on record in this one statement, once, or nothing: 'stale' when the bot
-- is gone or something it would cancel is not there any more as it was. A later press only gets what became of it.
${pressSql()}`;
}
