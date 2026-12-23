// Who may use this archie, kept in the database so that its owner can change it without a release. Design: notes/plan/people-command.md.
// No program can read or write the four tables. Each can ask about one person; the gateway can propose a change; a change is only made by
// people_confirm, which no program may execute yet.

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
  action text NOT NULL CHECK (action IN ('allow', 'remove')),
  person text NOT NULL,
  tools boolean NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz
);
CREATE TABLE people_changes (
  revision bigint PRIMARY KEY,
  action text NOT NULL,
  person text,
  tools boolean,
  by_owner text NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);

-- May this person use archie (or, with p_tools, connect their own tools) now? No policy: nobody. Held after a restore: only the owner.
-- The shared lock lasts as long as the caller's transaction, so what that transaction admits comes before a removal or not at all.
CREATE FUNCTION people_may(p_person text, p_tools boolean) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE
  policy people_policy%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock_shared('people_policy'::regclass::oid::bigint);
  SELECT * INTO policy FROM people_policy;
  IF NOT FOUND OR p_person IS NULL OR p_tools IS NULL THEN RETURN false; END IF;
  IF p_person = policy.owner THEN RETURN true; END IF;
  RETURN NOT policy.held AND EXISTS (SELECT 1 FROM people WHERE person = p_person AND (tools OR NOT p_tools));
END
$f$;

-- The owner asks for a change, in their recorded one-to-one direct message with archie's own app. Nothing changes yet. The newest one counts.
CREATE FUNCTION people_propose(p_surface text, p_workspace text, p_actor text, p_channel text, p_action text, p_person text, p_tools boolean)
RETURNS TABLE (status text, proposal uuid) LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE
  policy people_policy%ROWTYPE;
  had people%ROWTYPE;
  made uuid;
BEGIN
  PERFORM pg_advisory_xact_lock('people_policy'::regclass::oid::bigint);
  SELECT * INTO policy FROM people_policy;
  IF NOT FOUND OR (p_surface || ':' || p_actor) IS DISTINCT FROM policy.owner OR p_workspace IS DISTINCT FROM policy.owner_workspace
    OR NOT EXISTS (SELECT 1 FROM owner_dms d WHERE d.surface = p_surface AND d.workspace_id = p_workspace AND d.external_user_id = p_actor
      AND d.channel_id = p_channel AND d.app = policy.owner_app) THEN
    RETURN QUERY SELECT 'not_owner', NULL::uuid; RETURN;
  END IF;
  IF policy.held THEN RETURN QUERY SELECT 'held', NULL::uuid; RETURN; END IF;
  IF p_action IS NULL OR p_action NOT IN ('allow', 'remove') OR p_tools IS NULL OR p_person IS NULL
    OR p_person !~ '^(slack:[UW][A-Z0-9]{1,30}|discord:[0-9]{5,20})$' THEN
    RETURN QUERY SELECT 'bad_request', NULL::uuid; RETURN;
  END IF;
  IF p_person = policy.owner THEN RETURN QUERY SELECT 'owner', NULL::uuid; RETURN; END IF;
  SELECT * INTO had FROM people WHERE person = p_person;
  IF (p_action = 'remove' AND had.person IS NULL) OR (p_action = 'allow' AND had.person IS NOT NULL AND had.tools = p_tools) THEN
    RETURN QUERY SELECT 'no_change', NULL::uuid; RETURN;
  END IF;
  DELETE FROM people_proposals;
  INSERT INTO people_proposals (revision, action, person, tools, expires_at)
    VALUES (policy.revision, p_action, p_person, p_action = 'allow' AND p_tools, now() + interval '10 minutes') RETURNING id INTO made;
  RETURN QUERY SELECT 'proposed', made;
END
$f$;

-- Makes a proposed change, once, for the owner, while the list is still the one it was proposed on. Whoever may execute this has to have
-- proved who the owner is without the gateway's word. No program may yet.
CREATE FUNCTION people_confirm(p_proposal uuid, p_surface text, p_workspace text, p_actor text) RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE
  policy people_policy%ROWTYPE;
  asked people_proposals%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock('people_policy'::regclass::oid::bigint);
  SELECT * INTO policy FROM people_policy;
  IF NOT FOUND OR (p_surface || ':' || p_actor) IS DISTINCT FROM policy.owner OR p_workspace IS DISTINCT FROM policy.owner_workspace THEN RETURN 'not_owner'; END IF;
  IF policy.held THEN RETURN 'held'; END IF;
  SELECT * INTO asked FROM people_proposals WHERE id = p_proposal;
  IF NOT FOUND OR asked.used_at IS NOT NULL OR asked.expires_at <= clock_timestamp() OR asked.revision <> policy.revision OR asked.person = policy.owner THEN RETURN 'over'; END IF;
  IF asked.action = 'allow' THEN
    INSERT INTO people (person, tools) VALUES (asked.person, asked.tools) ON CONFLICT (person) DO UPDATE SET tools = excluded.tools;
  ELSE
    DELETE FROM people WHERE person = asked.person;
  END IF;
  UPDATE people_proposals SET used_at = now() WHERE id = asked.id;
  UPDATE people_policy SET revision = policy.revision + 1;
  INSERT INTO people_changes (revision, action, person, tools, by_owner) VALUES (policy.revision + 1, asked.action, asked.person, asked.tools, policy.owner);
  RETURN 'done';
END
$f$;
`;
}

/**
 * One program's question to the policy. A database that does not answer throws, and the caller must then let nothing through.
 * @returns {{ allowed(who: { surface: string, externalUserId: string }): Promise<boolean>, toolsAllowed(who: object): Promise<boolean> }}
 */
export function createPeople(db) {
  const ask = async (who, tools) => (await db.query('SELECT people_may($1, $2) AS ok', [`${who.surface}:${who.externalUserId}`, tools])).rows[0]?.ok === true;
  return { allowed: (who) => ask(who, false), toolsAllowed: (who) => ask(who, true) };
}

/**
 * Before any program starts, with the admin login: say who the owner is and which restore generation this is. Both must come from outside the
 * database and its disk, or a restore could bring them back too.
 * - first: the lists of the settings, only with the one-time permission to begin. Without it a database that has no policy is held, empty.
 * - another generation than the one confirmed: held, so only the owner gets in until they have confirmed the list.
 * - another owner or generation: nothing proposed before counts any more.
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
    if (!moved && !other) return { held: now.held };
    await tx.query('DELETE FROM people_proposals');
    // The new owner is not also somebody on the list, and the one before stays only if they are on it.
    await tx.query('DELETE FROM people WHERE person = $1', [owner]);
    const { rows: [next] } = await tx.query(`UPDATE people_policy SET revision = revision + 1, generation = $1, held = held OR $2, owner = $3, owner_workspace = $4, owner_app = $5
      RETURNING revision, held`, [generation, moved, owner, workspaceId, app]);
    await log(next.revision, moved ? 'hold' : 'owner');
    return { held: next.held };
  });
}
