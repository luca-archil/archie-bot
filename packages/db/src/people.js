// Who may use this archie, kept in the database so that its owner can change it without a release. Design: notes/plan/people-command.md.
// No program can read or write the four tables. Each can ask about one person. The gateway can only propose a change, and web can only make a
// proposed one, after the owner's own new sign-in with Slack or Discord for that one proposal.

/** Migration 0050: the one thing web can see of the policy, whose archie this is, for the owner's sign-in without a link. No row: they have no account yet. */
export function peopleOwnerSql() {
  return `-- The user the chat account on record as the owner belongs to. The account itself stays unread. since: the last change that ends what p_person was
-- let in for: another owner or restore, or taken off the list. It only grows, so being let in again later doesn't bring that back.
CREATE FUNCTION people_owner(p_person text) RETURNS TABLE (id uuid, since bigint) LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT i.user_id, (SELECT max(c.revision) FROM people_changes c WHERE c.action IN ('begin', 'hold') OR (c.action = 'remove' AND c.person = p_person))
  FROM people_policy p JOIN identities i
    ON (i.surface, i.workspace_id, i.external_user_id) = (split_part(p.owner, ':', 1), p.owner_workspace, split_part(p.owner, ':', 2));
$f$;
`;
}

// Only the owner chats on archie's own page, as their archie account: nobody can be put on the list for it. As SQL, between two lines of people_may.
const OWNERS_OWN = `  IF split_part(p_person, ':', 1) = 'web' THEN
    RETURN EXISTS (SELECT 1 FROM identities i JOIN identities o ON o.user_id = i.user_id
      WHERE (i.surface, i.workspace_id, i.external_user_id) = ('web', '', substr(p_person, strpos(p_person, ':') + 1))
        AND (o.surface, o.workspace_id, o.external_user_id) = (split_part(policy.owner, ':', 1), policy.owner_workspace, split_part(policy.owner, ':', 2)));
  END IF;
`;
const maySql = (create = 'CREATE', more = '') => `-- May this person use archie (or, with p_tools, connect their own tools) now? No policy: nobody. Held after a restore: only the owner.
-- The shared lock lasts as long as the caller's transaction, so what that transaction admits comes before a removal or not at all.
${create} FUNCTION people_may(p_person text, p_tools boolean) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE
  policy people_policy%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock_shared('people_policy'::regclass::oid::bigint);
  SELECT * INTO policy FROM people_policy;
  IF NOT FOUND OR p_person IS NULL OR p_tools IS NULL THEN RETURN false; END IF;
  IF p_person = policy.owner THEN RETURN true; END IF;
${more}  RETURN NOT policy.held AND EXISTS (SELECT 1 FROM people WHERE person = p_person AND (tools OR NOT p_tools));
END
$f$;
`;

/** Migration 0054: archie's own page as a place to chat, where people_may lets in only the owner. */
export const placesSql = () => `-- archie's own page can be a place to talk to a bot. A sign-in link (connect_links) stays with Slack and Discord.
ALTER TABLE identities DROP CONSTRAINT identities_surface_check,
  ADD CONSTRAINT identities_surface_check CHECK (surface IN ('slack', 'discord', 'web')),
  -- On the page the account is the person's archie account itself, so no row can stand for somebody else.
  ADD CONSTRAINT identities_web_check CHECK (surface <> 'web' OR (workspace_id = '' AND external_user_id = user_id::text));
ALTER TABLE threads DROP CONSTRAINT threads_surface_check, ADD CONSTRAINT threads_surface_check CHECK (surface IN ('slack', 'discord', 'web'));

${maySql('CREATE OR REPLACE', OWNERS_OWN)}`;
export const placesUndoSql = () => `-- What was said there can't be kept: the version before has no place for it.
DELETE FROM threads WHERE surface NOT IN ('slack', 'discord');
DELETE FROM identities WHERE surface NOT IN ('slack', 'discord');
ALTER TABLE threads DROP CONSTRAINT threads_surface_check, ADD CONSTRAINT threads_surface_check CHECK (surface IN ('slack', 'discord'));
ALTER TABLE identities DROP CONSTRAINT identities_web_check, DROP CONSTRAINT identities_surface_check, ADD CONSTRAINT identities_surface_check CHECK (surface IN ('slack', 'discord'));

${maySql('CREATE OR REPLACE')}`;

/** Migration 0029's tables and routines. */
export function peopleSql() {
  return `CREATE TABLE people_policy (
  one boolean PRIMARY KEY DEFAULT true CHECK (one),
  revision bigint NOT NULL DEFAULT 1,
  generation text NOT NULL CHECK (generation <> ''),
  held boolean NOT NULL,
  owner text NOT NULL CHECK (owner ~ '^(slack:[UW][A-Z0-9]{1,30}|discord:[0-9]{5,20})$'),
  owner_workspace text NOT NULL CHECK ((owner_workspace <> '') = (owner LIKE 'slack:%')),
  owner_app text NOT NULL CHECK (owner_app <> '')
);
CREATE TABLE people (
  person text PRIMARY KEY CHECK (person ~ '^(slack:[UW][A-Z0-9]{1,30}|discord:[0-9]{5,20})$'),
  tools boolean NOT NULL DEFAULT false
);
CREATE TABLE people_proposals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  revision bigint NOT NULL,
  action text NOT NULL CHECK (action IN ('allow', 'remove', 'look')),
  person text CHECK ((person IS NULL) = (action = 'look')),
  tools boolean NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  delivery text NOT NULL,
  state_hash text UNIQUE,
  proof_hash text
);
CREATE TABLE people_changes (
  revision bigint PRIMARY KEY,
  action text NOT NULL,
  person text,
  tools boolean,
  by_owner text NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);
-- Which chat account signed in for a web session, as service:id. Taken off the list, that account's sessions end, whatever else is linked.
ALTER TABLE web_sessions ADD COLUMN opened_by text;

${maySql()}
-- The owner asks for a change, in their recorded one-to-one direct message with archie's own app. Nothing changes yet. The newest one counts.
-- p_delivery: the service's id for this message. Delivered again it gets the same proposal, or 'repeat' once that is over: it never replaces one.
CREATE FUNCTION people_propose(p_surface text, p_workspace text, p_actor text, p_channel text, p_action text, p_person text, p_tools boolean, p_delivery text)
RETURNS TABLE (status text, proposal uuid) LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE
  policy people_policy%ROWTYPE;
  had people%ROWTYPE;
  made uuid;
  fresh boolean;
BEGIN
  PERFORM pg_advisory_xact_lock('people_policy'::regclass::oid::bigint);
  SELECT * INTO policy FROM people_policy;
  IF NOT FOUND OR (p_surface || ':' || p_actor) IS DISTINCT FROM policy.owner OR p_workspace IS DISTINCT FROM policy.owner_workspace THEN
    RETURN QUERY SELECT 'not_owner', NULL::uuid; RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM owner_dms d WHERE d.surface = p_surface AND d.workspace_id = p_workspace AND d.external_user_id = p_actor
      AND d.channel_id = p_channel AND d.app = policy.owner_app) THEN
    RETURN QUERY SELECT 'elsewhere', NULL::uuid; RETURN;
  END IF;
  IF p_delivery IS NULL OR p_delivery = '' THEN RETURN QUERY SELECT 'bad_request', NULL::uuid; RETURN; END IF;
  INSERT INTO surface_events (dedupe_key) VALUES ('people:' || p_delivery) ON CONFLICT DO NOTHING;
  fresh := FOUND;
  IF NOT fresh THEN
    SELECT o.id INTO made FROM people_proposals a CROSS JOIN LATERAL people_open(a.id) o WHERE a.delivery = p_delivery;
    IF made IS NOT NULL THEN RETURN QUERY SELECT 'proposed', made; RETURN; END IF;
  END IF;
  IF p_action IS NULL OR p_action NOT IN ('allow', 'remove', 'look') OR p_tools IS NULL OR (p_action = 'look') <> (p_person IS NULL)
    OR p_person !~ '^(slack:[UW][A-Z0-9]{1,30}|discord:[0-9]{5,20})$' THEN
    RETURN QUERY SELECT 'bad_request', NULL::uuid; RETURN;
  END IF;
  IF p_person = policy.owner THEN RETURN QUERY SELECT 'owner', NULL::uuid; RETURN; END IF;
  SELECT * INTO had FROM people WHERE person = p_person;
  IF (p_action = 'remove' AND had.person IS NULL) OR (p_action = 'allow' AND had.person IS NOT NULL AND had.tools = p_tools) THEN
    RETURN QUERY SELECT 'no_change', NULL::uuid; RETURN;
  END IF;
  IF NOT fresh THEN RETURN QUERY SELECT 'repeat', NULL::uuid; RETURN; END IF;
  DELETE FROM people_proposals;
  INSERT INTO people_proposals (revision, action, person, tools, expires_at, delivery)
    VALUES (policy.revision, p_action, p_person, p_action = 'allow' AND p_tools, now() + interval '10 minutes', p_delivery) RETURNING id INTO made;
  RETURN QUERY SELECT 'proposed', made;
END
$f$;

-- A proposal that can still be acted on: not used, not late, and the list is the one it was made on. Only for the routines below.
CREATE FUNCTION people_open(p_proposal uuid) RETURNS SETOF people_proposals LANGUAGE sql SECURITY DEFINER AS $f$
  SELECT a.* FROM people_proposals a JOIN people_policy p ON p.revision = a.revision
  WHERE a.id = p_proposal AND a.used_at IS NULL AND a.expires_at > clock_timestamp() AND a.person IS DISTINCT FROM p.owner
$f$;

-- Web begins a new sign-in for one proposal: which account has to sign in, and nothing about the proposal. A second one replaces the first.
CREATE FUNCTION people_start(p_proposal uuid, p_state text) RETURNS TABLE (surface text, workspace text) LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
  PERFORM pg_advisory_xact_lock('people_policy'::regclass::oid::bigint);
  IF p_state IS NULL OR p_state !~ '^[0-9a-f]{64}$' THEN RETURN; END IF;
  UPDATE people_proposals SET state_hash = p_state, proof_hash = NULL WHERE id IN (SELECT id FROM people_open(p_proposal));
  IF FOUND THEN RETURN QUERY SELECT split_part(owner, ':', 1), owner_workspace FROM people_policy; END IF;
END
$f$;

-- Who came back from that sign-in, by Slack's or Discord's word to web. It counts once, whoever it was. For the owner, p_proof opens the proposal.
CREATE FUNCTION people_signed(p_state text, p_surface text, p_workspace text, p_actor text, p_proof text) RETURNS TABLE (status text, proposal uuid)
LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE
  asked uuid;
BEGIN
  PERFORM pg_advisory_xact_lock('people_policy'::regclass::oid::bigint);
  UPDATE people_proposals SET state_hash = NULL WHERE state_hash = p_state RETURNING id INTO asked;
  IF asked IS NULL OR p_proof IS NULL OR p_proof !~ '^[0-9a-f]{64}$' OR NOT EXISTS (SELECT 1 FROM people_open(asked)) THEN
    RETURN QUERY SELECT 'over', NULL::uuid; RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM people_policy WHERE owner = p_surface || ':' || p_actor AND owner_workspace = p_workspace) THEN
    RETURN QUERY SELECT 'not_owner', NULL::uuid; RETURN;
  END IF;
  UPDATE people_proposals SET proof_hash = p_proof WHERE id = asked;
  RETURN QUERY SELECT 'signed', asked;
END
$f$;

-- What the owner is shown after it: the change, and the whole list as it is now.
CREATE FUNCTION people_shown(p_proposal uuid, p_proof text) RETURNS TABLE (action text, person text, tools boolean, held boolean, owner text, list jsonb)
LANGUAGE sql SECURITY DEFINER AS $f$
  SELECT a.action, a.person, a.tools, p.held, p.owner,
    (SELECT coalesce(jsonb_agg(jsonb_build_object('person', l.person, 'tools', l.tools) ORDER BY l.person), '[]') FROM people l)
  FROM people_open(p_proposal) a CROSS JOIN people_policy p WHERE a.proof_hash = p_proof
$f$;

-- Makes the change, once, while the list is still the one it was proposed on. After a restore the owner can change the list too, and it stays held:
-- only confirming the whole list, exactly as shown, ends the hold, in the same transaction.
CREATE FUNCTION people_confirm(p_proposal uuid, p_proof text) RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE
  policy people_policy%ROWTYPE;
  asked people_proposals%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock('people_policy'::regclass::oid::bigint);
  SELECT * INTO policy FROM people_policy;
  SELECT * INTO asked FROM people_open(p_proposal) a WHERE a.proof_hash = p_proof;
  IF asked.id IS NULL OR (asked.action = 'look' AND NOT policy.held) THEN RETURN 'over'; END IF;
  IF asked.action = 'allow' THEN
    INSERT INTO people (person, tools) VALUES (asked.person, asked.tools) ON CONFLICT (person) DO UPDATE SET tools = excluded.tools;
  ELSIF asked.action = 'remove' THEN
    DELETE FROM people WHERE person = asked.person;
  END IF;
  UPDATE people_proposals SET used_at = now(), proof_hash = NULL WHERE id = asked.id;
  UPDATE people_policy SET revision = policy.revision + 1, held = policy.held AND asked.action <> 'look';
  INSERT INTO people_changes (revision, action, person, tools, by_owner)
    VALUES (policy.revision + 1, CASE asked.action WHEN 'look' THEN 'keep' ELSE asked.action END, asked.person, asked.tools, policy.owner);
  RETURN 'done';
END
$f$;
`;
}

/** One routine of peopleSql() as the migration left it, to put it back. */
const as29 = (name) => { const sql = peopleSql(); const at = sql.indexOf(`CREATE FUNCTION ${name}(`); return sql.slice(at, sql.indexOf('$f$;\n', at) + 5).replace('CREATE FUNCTION', 'CREATE OR REPLACE FUNCTION'); };

/** What migration 0057 adds, for its rights. The ones it replaces keep theirs, except people_shown, which is made anew. */
export const ACCOUNTS_ROUTINES = ['people_owners(text, text)', 'people_same(text)', 'people_entry(text, boolean, boolean)', 'people_listed()',
  'people_may(text, boolean)', 'people_propose(text, text, text, text, text, text, boolean, text)', 'people_signed(text, text, text, text, text)', 'people_shown(uuid, text)',
  'people_confirm(uuid, text)', 'people_recorded(uuid)', 'people_look(uuid, uuid)', 'account_disconnect(text, text, text, text)', 'account_move(text, text, text, text, text, boolean)',
  'web_session_lives(text)', 'people_answered(uuid, text)', 'people_vouched(uuid, text, text)', 'web_session_sure(text)'];

const SHOWN = 'action text, person text, tools boolean, held boolean, owner text, list jsonb, asked jsonb';
const showing = (from) => `SELECT a.action, a.person, a.tools, p.held, p.owner, people_listed(), CASE WHEN a.person IS NOT NULL THEN people_entry(a.person, a.tools, false) END
  FROM ${from} a CROSS JOIN people_policy p`;

/** Migration 0057: a person is one archie account with their chat accounts under it. Being let in or taken off the list covers all of them. */
export const accountsSql = () => `-- What the service calls this account, from its last sign-in, so that people see a name and not an ID. NULL: not signed in since this was kept.
ALTER TABLE identities ADD COLUMN name text;
-- Whose sessions a removal ended. Kept here, because a session that is in use at that moment can't be deleted by it.
-- Its time is when it is written, not when its transaction began: a sign-in may have come in between, while it waited for the lock.
ALTER TABLE people_changes ADD COLUMN user_id uuid, ALTER COLUMN at SET DEFAULT clock_timestamp();
-- What the owner's yes is for: the chat accounts the person had when the owner signed in, with which account they did, and the session of archie's
-- page that vouched, if one did.
ALTER TABLE people_proposals ADD COLUMN about text[], ADD COLUMN signed_as text, ADD COLUMN signed_workspace text, ADD COLUMN signed_link uuid,
  ADD COLUMN session_hash text;
-- The owner signed in without a link: over when that is switched off.
ALTER TABLE web_sessions ADD COLUMN without_link boolean NOT NULL DEFAULT false;

-- Is this session of archie's page still good? Not once its person was taken off the list, or the account that signed in was disconnected, after it
-- began: being let in or connected again later doesn't bring it back.
CREATE FUNCTION web_session_lives(p_hash text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT EXISTS (SELECT 1 FROM web_sessions s WHERE s.id_hash = p_hash AND s.expires_at > now()
    AND (s.opened_by IS NULL OR EXISTS (SELECT 1 FROM identities i WHERE i.user_id = s.user_id AND i.surface || ':' || i.external_user_id = s.opened_by AND i.created_at <= s.created_at))
    AND NOT EXISTS (SELECT 1 FROM people_changes c WHERE c.action = 'remove' AND c.user_id = s.user_id AND c.at >= s.created_at))
$f$;

-- Is this chat account one of the owner's: the one on record, or another one of the same archie account? p_workspace: NULL for any.
CREATE FUNCTION people_owners(p_person text, p_workspace text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT EXISTS (SELECT 1 FROM people_policy p
    JOIN identities o ON (o.surface, o.workspace_id, o.external_user_id) = (split_part(p.owner, ':', 1), p.owner_workspace, split_part(p.owner, ':', 2))
    JOIN identities i ON i.user_id = o.user_id
    WHERE i.surface = split_part(p_person, ':', 1) AND i.external_user_id = split_part(p_person, ':', 2) AND (p_workspace IS NULL OR i.workspace_id = p_workspace))
$f$;

-- All chat accounts of the person this one belongs to, with this one, always in the same order.
CREATE FUNCTION people_same(p_person text) RETURNS text[] LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT array_agg(DISTINCT x.person ORDER BY x.person) FROM (SELECT p_person AS person
    UNION SELECT o.surface || ':' || o.external_user_id FROM identities i JOIN identities o ON o.user_id = i.user_id
    WHERE i.surface = split_part(p_person, ':', 1) AND i.external_user_id = split_part(p_person, ':', 2) AND i.surface <> 'web' AND o.surface <> 'web') x
$f$;

-- One person as the owner is shown them: their name, and each chat account with its own.
CREATE FUNCTION people_entry(p_person text, p_tools boolean, p_owner boolean) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT jsonb_build_object('person', p_person, 'tools', p_tools, 'owner', p_owner, 'name', max(x.called), 'accounts',
    coalesce(jsonb_agg(jsonb_build_object('surface', x.surface, 'id', x.external_user_id, 'name', x.name) ORDER BY x.created_at, x.surface) FILTER (WHERE x.surface IS NOT NULL),
      jsonb_build_array(jsonb_build_object('surface', split_part(p_person, ':', 1), 'id', split_part(p_person, ':', 2), 'name', NULL))))
  FROM (SELECT o.surface, o.external_user_id, o.name, o.created_at, u.display_name AS called FROM identities o JOIN users u ON u.id = o.user_id
    WHERE o.surface <> 'web' AND o.user_id = (SELECT i.user_id FROM identities i
      WHERE i.surface = split_part(p_person, ':', 1) AND i.external_user_id = split_part(p_person, ':', 2) AND i.surface <> 'web' ORDER BY i.created_at LIMIT 1)) x
$f$;

-- Everybody who may use archie, one entry for each person, the owner first.
CREATE FUNCTION people_listed() RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT jsonb_build_array(people_entry(p.owner, true, true)) || coalesce((SELECT jsonb_agg(people_entry(g.person, g.tools, false) ORDER BY g.person)
    FROM (SELECT min(l.person) AS person, bool_or(l.tools) AS tools FROM people l WHERE NOT people_owners(l.person, NULL) GROUP BY people_same(l.person)) g), '[]')
  FROM people_policy p
$f$;

-- May this chat account use archie (or, with p_tools, connect their own tools) now? It may if any account of the same person is on the list.
-- No policy: nobody. Held after a restore: only the owner, by the account on record, because the backup's links are not confirmed either.
-- The shared lock lasts as long as the caller's transaction, so what that transaction admits comes before a removal or not at all.
CREATE OR REPLACE FUNCTION people_may(p_person text, p_tools boolean) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE
  policy people_policy%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock_shared('people_policy'::regclass::oid::bigint);
  SELECT * INTO policy FROM people_policy;
  IF NOT FOUND OR p_person IS NULL OR p_tools IS NULL THEN RETURN false; END IF;
  IF p_person = policy.owner THEN RETURN true; END IF;
  -- archie's own page is the owner's alone: nobody can be put on the list for it.
  IF split_part(p_person, ':', 1) = 'web' THEN RETURN people_owners(p_person, ''); END IF;
  IF policy.held THEN RETURN false; END IF;
  RETURN people_owners(p_person, NULL) OR EXISTS (SELECT 1 FROM people WHERE person = ANY (people_same(p_person)) AND (tools OR NOT p_tools));
END
$f$;

${as29('people_propose')
    .replace("  IF NOT FOUND OR (p_surface || ':' || p_actor) IS DISTINCT FROM policy.owner OR p_workspace IS DISTINCT FROM policy.owner_workspace THEN",
      `  IF NOT FOUND OR p_surface IS NULL OR p_surface NOT IN ('slack', 'discord') OR p_actor IS NULL OR p_workspace IS NULL
    OR NOT ((p_surface || ':' || p_actor, p_workspace) = (policy.owner, policy.owner_workspace) OR (NOT policy.held AND people_owners(p_surface || ':' || p_actor, p_workspace))) THEN`)
    .replace('d.app = policy.owner_app)', "(d.app = policy.owner_app OR p_surface <> split_part(policy.owner, ':', 1)))")
    .replace('  had people%ROWTYPE;\n', '  had boolean; -- whether they may connect tools; NULL: not on the list\n')
    .replace('IF p_person = policy.owner THEN', 'IF p_person = policy.owner OR people_owners(p_person, NULL) THEN')
    .replace('SELECT * INTO had FROM people WHERE person = p_person;', 'SELECT bool_or(tools) INTO had FROM people WHERE person = ANY (people_same(p_person));')
    .replace("(p_action = 'remove' AND had.person IS NULL) OR (p_action = 'allow' AND had.person IS NOT NULL AND had.tools = p_tools)", "(p_action = 'remove' AND had IS NULL) OR (p_action = 'allow' AND had = p_tools)")}
-- Whose session this is, if it is good for what can't be taken back: its account may use archie now, and signed in within two hours (FRESH_MS in
-- apps/web/src/access.js). Without a policy the list is in the settings, and web asks there. A sign-out comes before this, or after the caller's transaction.
CREATE FUNCTION web_session_sure(p_hash text) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
  PERFORM 1 FROM web_sessions WHERE id_hash = p_hash FOR SHARE;
  RETURN (SELECT s.user_id FROM web_sessions s WHERE s.id_hash = p_hash AND s.opened_by IS NOT NULL AND s.created_at > clock_timestamp() - interval '2 hours'
    AND web_session_lives(p_hash) AND (NOT EXISTS (SELECT 1 FROM people_policy) OR people_may(s.opened_by, false)));
END
$f$;

-- A proposal the owner has signed in for and that still is what it was then: the same chat accounts, the owner's own account that signed in (not one
-- that was disconnected and linked again: signed_link is that link), and the session if one vouched.
CREATE FUNCTION people_answered(p_proposal uuid, p_proof text) RETURNS SETOF people_proposals LANGUAGE sql SECURITY DEFINER AS $f$
  SELECT a.* FROM people_open(p_proposal) a WHERE a.proof_hash = p_proof AND (a.person IS NULL OR a.about = people_same(a.person))
    AND (EXISTS (SELECT 1 FROM people_policy WHERE (owner, owner_workspace) = (a.signed_as, a.signed_workspace)) OR (EXISTS (SELECT 1 FROM identities i WHERE i.id = a.signed_link) AND people_owners(a.signed_as, a.signed_workspace)))
    AND (a.session_hash IS NULL OR web_session_sure(a.session_hash) IS NOT NULL)
$f$;

${as29('people_signed')
    .replace('SET proof_hash = p_proof WHERE id = asked;', 'SET proof_hash = p_proof, session_hash = NULL, about = people_same(person), signed_as = p_surface || \':\' || p_actor, signed_workspace = p_workspace,\n    signed_link = (SELECT i.id FROM identities i WHERE (i.surface, i.workspace_id, i.external_user_id) = (p_surface, p_workspace, p_actor)) WHERE id = asked;')
    .replace("WHERE owner = p_surface || ':' || p_actor AND owner_workspace = p_workspace)", `WHERE (owner, owner_workspace) = (p_surface || ':' || p_actor, p_workspace)
      OR (NOT held AND p_workspace IS NOT NULL AND people_owners(p_surface || ':' || p_actor, p_workspace)))`)}
-- It wasn't a sign-in of its own but this session's: the proof ends with it.
CREATE FUNCTION people_vouched(p_proposal uuid, p_proof text, p_session text) RETURNS boolean LANGUAGE sql SECURITY DEFINER AS $f$
  UPDATE people_proposals SET session_hash = p_session WHERE id = p_proposal AND proof_hash = p_proof AND p_session IS NOT NULL RETURNING true
$f$;

-- What the owner is shown after it: the change, who it is about, and the whole list as it is now.
DROP FUNCTION people_shown(uuid, text);
CREATE FUNCTION people_shown(p_proposal uuid, p_proof text) RETURNS TABLE (${SHOWN}) LANGUAGE sql SECURITY DEFINER AS $f$
  ${showing('people_answered(p_proposal, p_proof)')}
$f$;

-- Which chat account is the owner's one on record, for that person themselves; NULL for everybody else.
CREATE FUNCTION people_recorded(p_user uuid) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT p.owner FROM people_policy p JOIN identities o ON (o.surface, o.workspace_id, o.external_user_id) = (split_part(p.owner, ':', 1), p.owner_workspace, split_part(p.owner, ':', 2))
  WHERE o.user_id = p_user
$f$;

-- The same to the owner who is signed in to archie's page already and only wants to look. Never a change, and not after a restore.
CREATE FUNCTION people_look(p_proposal uuid, p_user uuid) RETURNS TABLE (${SHOWN}) LANGUAGE sql SECURITY DEFINER AS $f$
  ${showing('people_open(p_proposal)')} WHERE a.action = 'look' AND NOT p.held AND people_recorded(p_user) IS NOT NULL
$f$;

${as29('people_confirm')
    .replace('FROM people_open(p_proposal) a WHERE a.proof_hash = p_proof', 'FROM people_answered(p_proposal, p_proof)')
    .replace("(asked.action = 'look' AND NOT policy.held) THEN", "(asked.action = 'look' AND NOT policy.held)\n    OR people_owners(asked.person, NULL) /* linked to the owner since it was asked */ THEN")
    .replace("    INSERT INTO people (person, tools)", '    DELETE FROM people WHERE person = ANY (people_same(asked.person));\n    INSERT INTO people (person, tools)')
    .replace(' ON CONFLICT (person) DO UPDATE SET tools = excluded.tools', '')
    .replace('DELETE FROM people WHERE person = asked.person;', `DELETE FROM people WHERE person = ANY (people_same(asked.person));
    -- One that is in use this moment holds its row and waits for the lock above. The change written down below ends that one (web_session_lives).
    DELETE FROM web_sessions WHERE id_hash IN (SELECT s.id_hash FROM web_sessions s JOIN identities i ON i.user_id = s.user_id
      WHERE i.surface || ':' || i.external_user_id = asked.person FOR UPDATE OF s SKIP LOCKED);`)
    .replace('(revision, action, person, tools, by_owner)', '(revision, action, person, tools, by_owner, at, user_id)')
    .replace('asked.person, asked.tools, policy.owner);', `asked.person, asked.tools, policy.owner, clock_timestamp(), (SELECT i.user_id FROM identities i
      WHERE i.surface || ':' || i.external_user_id = asked.person AND i.surface <> 'web' ORDER BY i.created_at LIMIT 1));`)}
-- The person takes one of their chat accounts off their archie. That account has no access any more, unless it is let in again.
CREATE FUNCTION account_disconnect(p_session text, p_surface text, p_workspace text, p_id text) RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE
  p_user uuid;
  gone text := p_surface || ':' || p_id;
  stays identities%ROWTYPE;
  had boolean;
BEGIN
  PERFORM pg_advisory_xact_lock('people_policy'::regclass::oid::bigint);
  p_user := web_session_sure(p_session); -- only now: they may have been taken off the list while this waited
  IF p_user IS NULL THEN RETURN 'sign_in_again'; END IF;
  PERFORM 1 FROM users WHERE id = p_user AND deleting_at IS NULL FOR SHARE;
  IF NOT FOUND THEN RETURN 'over'; END IF;
  PERFORM 1 FROM identities WHERE (user_id, surface, workspace_id, external_user_id) = (p_user, p_surface, p_workspace, p_id) AND surface <> 'web' FOR UPDATE;
  IF NOT FOUND THEN RETURN 'over'; END IF;
  IF EXISTS (SELECT 1 FROM people_policy WHERE (owner, owner_workspace) = (gone, p_workspace)) THEN RETURN 'owner_account'; END IF;
  SELECT * INTO stays FROM identities WHERE user_id = p_user AND surface <> 'web' AND (surface, workspace_id, external_user_id) <> (p_surface, p_workspace, p_id) ORDER BY created_at, id LIMIT 1;
  IF NOT FOUND THEN RETURN 'last_account'; END IF;
  -- The place on the list stays with the person, whichever of their accounts it was given to.
  SELECT bool_or(tools) INTO had FROM people WHERE person = ANY (people_same(gone));
  IF had IS NOT NULL THEN
    DELETE FROM people WHERE person = ANY (people_same(gone));
    IF NOT people_owners(gone, NULL) THEN INSERT INTO people (person, tools) VALUES (stays.surface || ':' || stays.external_user_id, had); END IF;
    UPDATE people_policy SET revision = revision + 1;
    INSERT INTO people_changes (revision, action, person, tools, by_owner) SELECT revision, 'disconnect', gone, had, stays.surface || ':' || stays.external_user_id FROM people_policy;
  END IF;
  -- What waits for an answer in that account's direct message ends, and what bots send by themselves goes to the account that stays.
  UPDATE tool_approvals SET status = 'cancelled' WHERE user_id = p_user AND card_surface = p_surface AND card_workspace = p_workspace AND status IN ('pending', 'approved');
  UPDATE bots SET home_channel = jsonb_build_object('surface', stays.surface, 'workspaceId', stays.workspace_id, 'externalUserId', stays.external_user_id)
    WHERE user_id = p_user AND home_channel->>'surface' = p_surface AND home_channel->>'externalUserId' = p_id;
  DELETE FROM web_sessions WHERE id_hash IN (SELECT s.id_hash FROM web_sessions s WHERE s.user_id = p_user AND s.opened_by = gone FOR UPDATE SKIP LOCKED);
  DELETE FROM connect_links WHERE (surface, workspace_id, external_user_id) = (p_surface, p_workspace, p_id);
  DELETE FROM identities WHERE (user_id, surface, workspace_id, external_user_id) = (p_user, p_surface, p_workspace, p_id);
  RETURN 'done';
END
$f$;

-- A chat account that has an archie of its own joins the one of whoever has this session, who just signed in to both. Only if nothing was ever made in the other
-- one: then that empty account is removed. p_go: false only asks whether it could.
CREATE FUNCTION account_move(p_session text, p_surface text, p_workspace text, p_id text, p_name text, p_go boolean) RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE
  p_user uuid;
  other uuid;
BEGIN
  PERFORM pg_advisory_xact_lock('people_policy'::regclass::oid::bigint);
  p_user := web_session_sure(p_session);
  IF p_user IS NULL THEN RETURN 'sign_in_again'; END IF;
  PERFORM 1 FROM users WHERE id = p_user AND deleting_at IS NULL FOR SHARE;
  IF NOT FOUND OR p_surface = 'web' OR EXISTS (SELECT 1 FROM identities WHERE user_id = p_user AND surface = p_surface) THEN RETURN 'over'; END IF;
  SELECT user_id INTO other FROM identities WHERE (surface, workspace_id, external_user_id) = (p_surface, p_workspace, p_id);
  IF NOT FOUND THEN RETURN 'over'; END IF;
  -- The owner's archie stays the owner's: they add the other account from there.
  IF people_owners(p_surface || ':' || p_id, p_workspace) THEN RETURN 'owner_account'; END IF;
  -- Not waiting for it: whoever holds it may be waiting for the lock above.
  PERFORM 1 FROM users WHERE id = other FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN 'over'; END IF;
  IF EXISTS (SELECT 1 FROM users WHERE id = other AND (deleting_at IS NOT NULL OR home_disk_id IS NOT NULL OR profile_disk_id IS NOT NULL OR sandbox_id IS NOT NULL
        OR claude_auth IS NOT NULL OR claude_signed_in))
    OR EXISTS (SELECT 1 FROM identities WHERE user_id = other AND (surface, workspace_id, external_user_id) <> (p_surface, p_workspace, p_id))
    OR EXISTS (SELECT 1 FROM bots WHERE user_id = other) OR EXISTS (SELECT 1 FROM connections WHERE user_id = other) OR EXISTS (SELECT 1 FROM connection_secrets WHERE user_id = other)
    OR EXISTS (SELECT 1 FROM usage_events WHERE user_id = other) OR EXISTS (SELECT 1 FROM run_launches WHERE user_id = other) OR EXISTS (SELECT 1 FROM machine_slots WHERE user_id = other)
    OR EXISTS (SELECT 1 FROM chores WHERE user_id = other) OR EXISTS (SELECT 1 FROM discord_secrets WHERE user_id = other)
    OR EXISTS (SELECT 1 FROM profile_facts WHERE user_id = other) OR EXISTS (SELECT 1 FROM profiles WHERE user_id = other AND saved_facts > 0) THEN RETURN 'not_empty'; END IF;
  IF NOT p_go THEN RETURN 'can'; END IF;
  DELETE FROM users WHERE id = other;
  INSERT INTO identities (user_id, surface, workspace_id, external_user_id, name) VALUES (p_user, p_surface, p_workspace, p_id, p_name);
  RETURN 'done';
END
$f$;
`;
export const accountsUndoSql = () => `-- The accounts stay linked; each one needs its own place on the list again, as before.
DROP FUNCTION account_move(text, text, text, text, text, boolean);
DROP FUNCTION account_disconnect(text, text, text, text);
DROP FUNCTION people_look(uuid, uuid);
DROP FUNCTION people_recorded(uuid);
DROP FUNCTION people_shown(uuid, text);
${maySql('CREATE OR REPLACE', OWNERS_OWN)}
${['people_propose', 'people_signed', 'people_shown', 'people_confirm'].map(as29).join('\n')}
DROP FUNCTION people_vouched(uuid, text, text);
DROP FUNCTION people_answered(uuid, text);
DROP FUNCTION web_session_sure(text);
DROP FUNCTION web_session_lives(text);
DROP FUNCTION people_listed();
DROP FUNCTION people_entry(text, boolean, boolean);
DROP FUNCTION people_same(text);
DROP FUNCTION people_owners(text, text);
ALTER TABLE people_proposals DROP COLUMN about, DROP COLUMN signed_as, DROP COLUMN signed_workspace, DROP COLUMN signed_link, DROP COLUMN session_hash;
ALTER TABLE web_sessions DROP COLUMN without_link;
ALTER TABLE people_changes DROP COLUMN user_id, ALTER COLUMN at SET DEFAULT now();
ALTER TABLE identities DROP COLUMN name;
`;

/**
 * One program's question to the policy. A database that does not answer throws, and the caller must then let nothing through.
 * tx: asked in that transaction, the answer holds until it ends, because a change of the list waits for it.
 * @returns {{ allowed(who: { surface: string, externalUserId: string }, tx?: object): Promise<boolean>, toolsAllowed(who: object, tx?: object): Promise<boolean> }}
 */
export function createPeople(db) {
  const ask = async (who, tools, tx = db) => (await tx.query('SELECT people_may($1, $2) AS ok', [`${who.surface}:${who.externalUserId}`, tools])).rows[0]?.ok === true;
  return { allowed: (who, tx) => ask(who, false, tx), toolsAllowed: (who, tx) => ask(who, true, tx) };
}

/**
 * Before any program starts, with the admin login: say who the owner is and which restore generation this is. Both must come from outside the
 * database and its disk, or a restore could bring them back too.
 * - first: the lists of the settings, only with the one-time permission to begin. Without it a database that has no policy is held, empty.
 * - another generation than the one confirmed: held, so only the owner gets in until they have confirmed the list.
 * - another owner, workspace or app in the same generation: refused, nothing is changed. It may be a start sent for the owner before that
 *   arrives late, and nothing here could tell. After a restore the owner may be another.
 * - another generation: nothing proposed before counts any more, and everybody signs in to the page again.
 * @param {{ transaction: Function }} db
 * @param {{ owner: string, workspaceId?: string, app: string, generation: string, first?: { people: readonly string[], tools: readonly string[] } | null }} o
 * @returns {Promise<{ held: boolean }>}
 */
export async function startPeople(db, { owner, workspaceId = '', app, generation, first = null }) {
  if (first && !first.tools.every((p) => p === owner || first.people.includes(p))) throw new Error('Somebody may connect tools who may not use archie');
  return db.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock('people_policy'::regclass::oid::bigint)");
    const { rows: [now] } = await tx.query('SELECT * FROM people_policy');
    const log = (revision, action) => tx.query('INSERT INTO people_changes (revision, action, by_owner) VALUES ($1, $2, $3)', [revision, action, owner]);
    if (!now) {
      // Rows without a policy are not a list anybody confirmed.
      await tx.query('DELETE FROM people');
      await tx.query('DELETE FROM people_proposals');
      await tx.query('DELETE FROM web_sessions');
      const { rows: [{ next }] } = await tx.query('SELECT coalesce(max(revision), 0)::bigint + 1 AS next FROM people_changes');
      await tx.query('INSERT INTO people_policy (revision, generation, held, owner, owner_workspace, owner_app) VALUES ($1, $2, $3, $4, $5, $6)', [next, generation, !first, owner, workspaceId, app]);
      for (const person of new Set(first?.people)) if (person !== owner) await tx.query('INSERT INTO people (person, tools) VALUES ($1, $2)', [person, first.tools.includes(person)]);
      await log(next, first ? 'begin' : 'hold');
      return { held: !first };
    }
    const moved = now.generation !== generation;
    const other = now.owner !== owner || now.owner_workspace !== workspaceId || now.owner_app !== app;
    if (!moved && other) throw Object.assign(new Error('The list of people has another owner, workspace or app'), { code: 'PEOPLE_OWNER' });
    if (!moved) return { held: now.held };
    await tx.query('DELETE FROM people_proposals');
    await tx.query('DELETE FROM web_sessions'); // the backup's: signed in with accounts nobody has confirmed since
    // The new owner is not also somebody on the list, and the one before stays only if they are on it.
    await tx.query('DELETE FROM people WHERE person = $1', [owner]);
    const { rows: [next] } = await tx.query(`UPDATE people_policy SET revision = revision + 1, generation = $1, held = true, owner = $2, owner_workspace = $3, owner_app = $4
      RETURNING revision, held`, [generation, owner, workspaceId, app]);
    await log(next.revision, 'hold');
    return { held: next.held };
  });
}
