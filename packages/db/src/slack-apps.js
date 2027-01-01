// A bot's own Slack app: its table and the routines that write it. The two tokens are one entry in the vault that also has the Discord ones,
// on record in the same list (discord_secrets) under slack/<owner>/<bot>/<app>/<generation>, so an account's deletion closes, deletes
// and waits for them like the others. Generations come from the same sequence, which never gives a number twice.
// No program writes the table itself. Migrations 0032 and 0033 are built from this text, 0034 (others in a channel) from guests.js, 0035 (joining in)
// from joins.js, and a test keeps them equal.

const REF = (t) => `'slack/' || ${t}.user_id || '/' || ${t}.bot_id || '/' || ${t}.app_id || '/' || ${t}.version`;

/** signature -> the programs that may execute it (none: only the other routines do) */
export const SLACK_APP_ROUTINES = Object.freeze({
  'slack_apps_drop(uuid, uuid)': [],
  'slack_bot_unlink(uuid, uuid)': ['web', 'worker'],
  'slack_secret_reserve(uuid, uuid, text, integer)': ['web'],
  'slack_app_attach(uuid, uuid, text, text, text, text, integer)': ['web'],
  'slack_app_mark_broken(uuid, integer)': ['gateway'],
  'slack_app_channels(uuid, uuid, integer, boolean)': ['web'], // migration 0033
  'slack_app_guests(uuid, uuid, integer, boolean)': ['web'], // migration 0034
  'slack_guest_admit(uuid, integer, integer, text, text, jsonb, text)': ['gateway'], // and the gateway's way to guest_messages for Slack
  'slack_app_joins(uuid, uuid, integer, boolean)': ['web'], // migration 0035
  'slack_join_look(uuid, integer, integer, text, jsonb)': ['gateway'], // and to join_looks
  'slack_app_level(uuid, uuid, integer, text, text)': ['web'], // migration 0036
});

/** What the gateway reads of it, by name. */
export const SLACK_APP_READS = Object.freeze(['bot_id', 'user_id', 'app_id', 'team_id', 'bot_user_id', 'version', 'status', 'channels', 'guests', 'guests_rev', 'joins', 'joins_rev']);

export function slackAppTablesSql() {
  return `-- status: ok; broken: Slack no longer takes a token; disabled: unlinked, its tokens are deleted next and then the row.
CREATE TABLE bot_slack_apps (
  bot_id      uuid PRIMARY KEY REFERENCES bots (id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  app_id      text NOT NULL UNIQUE CHECK (app_id ~ '^A[A-Z0-9]{1,30}$'),
  team_id     text NOT NULL CHECK (team_id ~ '^T[A-Z0-9]{1,30}$'),
  bot_user_id text NOT NULL CHECK (bot_user_id ~ '^[UW][A-Z0-9]{1,30}$'),
  app_name    text NOT NULL CHECK (char_length(app_name) BETWEEN 1 AND 100),
  status      text NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'broken', 'disabled')),
  version     integer NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX bot_slack_apps_user_idx ON bot_slack_apps (user_id);
-- How often a bot's Slack app was unlinked (no row: 0). A save reads it first, and does nothing when it is no longer the same.
CREATE TABLE slack_unlinks (
  bot_id uuid PRIMARY KEY REFERENCES bots (id) ON DELETE CASCADE,
  n      integer NOT NULL
);
`;
}

export const SLACK_ATTACH_ROUTINES = Object.freeze(['slack_app_attach(uuid, uuid, text, text, text, text, integer)']);
/** Since migration 0082. before: as 0032 made it, which took the bot before the app. replace: it is there already. */
export const slackAttachSql = ({ before = false, replace = !before } = {}) => `-- 1: the app is on. 0: something changed since the reservation, and nothing was done. The workspace must be one the owner is linked in: only
-- there can the bot tell who its owner is.
${replace ? 'CREATE OR REPLACE' : 'CREATE'} FUNCTION slack_app_attach(p_bot uuid, p_user uuid, p_app_id text, p_team text, p_bot_user_id text, p_name text, p_gen integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE
  n integer;
  seen integer;
  began integer;
  old_ref text;
  new_ref text := 'slack/' || p_user || '/' || p_bot || '/' || p_app_id || '/' || p_gen;
BEGIN
  SELECT s.replaces, s.unlinks INTO seen, began FROM discord_secrets s WHERE s.ref = new_ref AND s.user_id = p_user AND s.state = 'pending' AND NOT s.closed FOR UPDATE;
  IF NOT FOUND THEN RETURN 0; END IF;
  PERFORM 1 FROM slack_unlinks c WHERE c.bot_id = p_bot AND c.n = began FOR SHARE;
  IF NOT FOUND THEN RETURN 0; END IF;
${before ? '' : `  -- The owner, the app, the bot: the order in which whatever turns something on for the bot takes them, so that neither waits for the other.
  PERFORM 1 FROM users u WHERE u.id = p_user AND u.deleting_at IS NULL FOR SHARE;
  IF NOT FOUND THEN RETURN 0; END IF;
  PERFORM 1 FROM bot_slack_apps a WHERE a.bot_id = p_bot AND a.user_id = p_user FOR UPDATE;
`}  PERFORM 1 FROM bots b JOIN users u ON u.id = b.user_id WHERE b.id = p_bot AND b.user_id = p_user AND b.deleted_at IS NULL AND u.deleting_at IS NULL FOR SHARE OF u, b;
  IF NOT FOUND THEN RETURN 0; END IF;
  PERFORM 1 FROM identities i WHERE i.user_id = p_user AND i.surface = 'slack' AND i.workspace_id = p_team;
  IF NOT FOUND THEN RETURN 0; END IF;
  IF seen IS NULL THEN
    INSERT INTO bot_slack_apps (bot_id, user_id, app_id, team_id, bot_user_id, app_name, version)
      VALUES (p_bot, p_user, p_app_id, p_team, p_bot_user_id, p_name, p_gen) ON CONFLICT (bot_id) DO NOTHING;
  ELSE
    SELECT ${REF('a')} INTO old_ref FROM bot_slack_apps a WHERE a.bot_id = p_bot AND a.user_id = p_user AND a.version = seen;
    UPDATE bot_slack_apps SET app_id = p_app_id, team_id = p_team, bot_user_id = p_bot_user_id, app_name = p_name, status = 'ok', version = p_gen, updated_at = now()
     WHERE bot_id = p_bot AND user_id = p_user AND version = seen AND p_gen > seen;
  END IF;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n = 1 THEN
    UPDATE discord_secrets SET state = 'active' WHERE ref = new_ref AND user_id = p_user;
    UPDATE discord_secrets SET state = 'retired' WHERE ref = old_ref AND user_id = p_user AND ref <> new_ref;
  END IF;
  RETURN n;
END
$f$;

`;

export function slackAppRoutinesSql() {
  return `-- The count goes up first: an attach holds the count's row, so it is either finished here already or finds another count and does nothing.
CREATE FUNCTION slack_apps_drop(p_user uuid, p_bot uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
  INSERT INTO slack_unlinks AS u (bot_id, n) SELECT b.id, 1 FROM bots b WHERE b.user_id = p_user AND (p_bot IS NULL OR b.id = p_bot) ORDER BY b.id
    ON CONFLICT (bot_id) DO UPDATE SET n = u.n + 1;
  UPDATE discord_secrets s SET state = 'retired' FROM bot_slack_apps a
   WHERE a.user_id = p_user AND (p_bot IS NULL OR a.bot_id = p_bot) AND a.status <> 'disabled' AND s.state = 'active' AND s.user_id = p_user AND s.ref = ${REF('a')};
  UPDATE bot_slack_apps SET status = 'disabled', version = nextval('discord_app_generation'), updated_at = now()
   WHERE user_id = p_user AND (p_bot IS NULL OR bot_id = p_bot) AND status <> 'disabled';
END
$f$;

CREATE FUNCTION slack_bot_unlink(p_user uuid, p_bot uuid) RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$
  SELECT slack_apps_drop(p_user, p_bot) WHERE p_bot IS NOT NULL;
$f$;

-- Takes a generation and puts the vault name on record before anything is in the vault. No row: the owner is going, the bot is not theirs, or
-- it was unlinked since the save began.
CREATE FUNCTION slack_secret_reserve(p_user uuid, p_bot uuid, p_app text, p_unlinks integer) RETURNS TABLE (gen integer, ref text)
LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE g integer; r text; w integer;
BEGIN
  IF p_app !~ '^A[A-Z0-9]{1,30}$' THEN RETURN; END IF;
  PERFORM 1 FROM bots b JOIN users u ON u.id = b.user_id
   WHERE b.id = p_bot AND b.user_id = p_user AND b.deleted_at IS NULL AND u.deleting_at IS NULL FOR SHARE OF u;
  IF NOT FOUND THEN RETURN; END IF;
  INSERT INTO slack_unlinks (bot_id, n) VALUES (p_bot, 0) ON CONFLICT (bot_id) DO NOTHING;
  PERFORM 1 FROM slack_unlinks c WHERE c.bot_id = p_bot AND c.n = p_unlinks;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT a.version INTO w FROM bot_slack_apps a WHERE a.bot_id = p_bot AND a.user_id = p_user;
  g := nextval('discord_app_generation');
  r := 'slack/' || p_user || '/' || p_bot || '/' || p_app || '/' || g;
  INSERT INTO discord_secrets (ref, user_id, state, replaces, unlinks) VALUES (r, p_user, 'pending', w, p_unlinks);
  RETURN QUERY SELECT g, r;
END
$f$;

${slackAttachSql({ before: true })}CREATE FUNCTION slack_app_mark_broken(p_bot uuid, p_gen integer) RETURNS SETOF uuid LANGUAGE sql SECURITY DEFINER AS $f$
  UPDATE bot_slack_apps SET status = 'broken', updated_at = now() WHERE bot_id = p_bot AND version = p_gen AND status = 'ok' RETURNING user_id;
$f$;

-- As before, and a name that a linked Slack app points at is not a leftover either.
CREATE OR REPLACE FUNCTION discord_secrets_close(p_user uuid, p_pending_ms integer) RETURNS TABLE (ref text, user_id uuid) LANGUAGE sql SECURITY DEFINER AS $f$
  UPDATE discord_secrets s SET closed = true WHERE (p_user IS NULL OR s.user_id = p_user)
    AND NOT EXISTS (SELECT 1 FROM bot_discord_apps b WHERE b.status <> 'disabled' AND s.ref = 'discord/' || b.user_id || '/' || b.bot_id || '/' || b.app_id || '/' || b.version)
    AND NOT EXISTS (SELECT 1 FROM bot_slack_apps a WHERE a.status <> 'disabled' AND s.ref = ${REF('a')})
    AND (s.state IN ('abandoned', 'retired') OR (s.state = 'pending' AND s.created_at < now() - p_pending_ms * interval '1 millisecond')
      OR (s.state = 'active' AND s.created_at < now() - interval '1 day'))
    RETURNING s.ref, s.user_id;
$f$;

CREATE OR REPLACE FUNCTION discord_secrets_finish(p_user uuid, p_refs text[]) RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$
  DELETE FROM discord_secrets WHERE ref = ANY (p_refs) AND closed AND (p_user IS NULL OR user_id = p_user);
  DELETE FROM bot_discord_apps WHERE status = 'disabled' AND (p_user IS NULL OR user_id = p_user);
  DELETE FROM bot_slack_apps WHERE status = 'disabled' AND (p_user IS NULL OR user_id = p_user);
$f$;

-- As before, and the account's own Slack apps are unlinked with its Discord ones.
CREATE OR REPLACE FUNCTION account_deletion_unlink(p_user uuid, p_chore uuid, p_claim uuid) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
  IF NOT account_deletion_live(p_user, p_chore, p_claim) THEN RETURN false; END IF;
  PERFORM discord_apps_drop(p_user, NULL);
  PERFORM slack_apps_drop(p_user, NULL);
  RETURN true;
END
$f$;
`;
}

/** Migration 0033. */
export function slackChannelsSql() {
  return `-- The owner's switch: whether the bot answers them where they mention it in a channel. Off unless they turn it on, whatever the app was given in Slack,
-- and off again with another app, another workspace or an unlink.
ALTER TABLE bot_slack_apps ADD COLUMN channels boolean NOT NULL DEFAULT false;
CREATE FUNCTION channels_reset() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $f$
BEGIN
  IF NEW.app_id <> OLD.app_id OR NEW.team_id <> OLD.team_id OR NEW.status = 'disabled' OR OLD.status = 'disabled' THEN NEW.channels := false; END IF;
  RETURN NEW;
END
$f$;
REVOKE ALL ON FUNCTION channels_reset() FROM PUBLIC;
CREATE TRIGGER channels_reset BEFORE UPDATE ON bot_slack_apps FOR EACH ROW EXECUTE FUNCTION channels_reset();

-- p_on: answering mentions in channels. p_gen: the installation the owner was looking at.
CREATE FUNCTION slack_app_channels(p_user uuid, p_bot uuid, p_gen integer, p_on boolean) RETURNS integer LANGUAGE sql SECURITY DEFINER AS $f$
  WITH changed AS (
    UPDATE bot_slack_apps SET channels = p_on, updated_at = now()
     WHERE bot_id = p_bot AND user_id = p_user AND version = p_gen AND status <> 'disabled' RETURNING 1)
  SELECT count(*)::int FROM changed;
$f$;
`;
}
