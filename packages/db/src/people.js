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

// Services only the owner is on, by an account linked to theirs: nobody can be put on the list for these. As SQL, between two lines of people_may.
const OWNERS_OWN = `  IF split_part(p_person, ':', 1) IN ('telegram', 'web') THEN
    RETURN EXISTS (SELECT 1 FROM identities i JOIN identities o ON o.user_id = i.user_id
      WHERE (i.surface, i.workspace_id, i.external_user_id) = (split_part(p_person, ':', 1), '', substr(p_person, strpos(p_person, ':') + 1))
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

/** Migration 0053: room for two more chat services, and people_may knows whose accounts on them count. */
export const placesSql = () => `-- Telegram and archie's own page can be places to talk to a bot. A sign-in link (connect_links) stays with Slack and Discord.
ALTER TABLE identities DROP CONSTRAINT identities_surface_check,
  ADD CONSTRAINT identities_surface_check CHECK (surface IN ('slack', 'discord', 'telegram', 'web')),
  -- On the page the account is the person's archie account itself, so no row can stand for somebody else.
  ADD CONSTRAINT identities_web_check CHECK (surface <> 'web' OR (workspace_id = '' AND external_user_id = user_id::text));
ALTER TABLE threads DROP CONSTRAINT threads_surface_check, ADD CONSTRAINT threads_surface_check CHECK (surface IN ('slack', 'discord', 'telegram', 'web'));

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
 * - another generation: nothing proposed before counts any more.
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
    // The new owner is not also somebody on the list, and the one before stays only if they are on it.
    await tx.query('DELETE FROM people WHERE person = $1', [owner]);
    const { rows: [next] } = await tx.query(`UPDATE people_policy SET revision = revision + 1, generation = $1, held = true, owner = $2, owner_workspace = $3, owner_app = $4
      RETURNING revision, held`, [generation, owner, workspaceId, app]);
    await log(next.revision, 'hold');
    return { held: next.held };
  });
}
