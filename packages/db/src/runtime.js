// Scoped runtime database logins, phase A: one NOLOGIN group role per program, table-level least privilege, and a check each
// program makes on its own connection. Design: notes/plan/scoped-runtime-logins.md and Red Team's
// notes/security/2026-12-22-live-postgres-runtime-roles.md. The admin login stays the only one that migrates, backs up or lays out roles.

/** The group role each program's login is a member of. A login is a member of its one role and nothing else. */
export const RUNTIME_ROLES = Object.freeze({ gateway: 'archie_gateway', web: 'archie_web', worker: 'archie_worker' });
const SERVICES = Object.keys(RUNTIME_ROLES);

// I insert, U update, D delete. Nothing else is ever granted (no TRUNCATE, TRIGGER, REFERENCES). Derived from what each program
// runs today (its own SQL, the typed functions it calls and the library code it uses), so a program works with exactly its writes.
const GRANTS = {
  gateway: {
    surface_events: 'ID', runs: 'IU', chores: 'I', threads: 'IU', connect_links: 'ID', live_sessions: 'IUD', owner_dms: 'IU', triggers: 'IUD',
    wake_command_results: 'IU', profile_facts: 'IUD', profiles: 'IU',
  },
  web: {
    bots: 'IU', bot_connections: 'IUD', connections: 'IUD', connection_secrets: 'IUD', connect_links: 'IUD',
    gateway_copy_ack: 'IUD', identities: 'IU', oauth_states: 'IUD', users: 'IU', web_sessions: 'IUD',
    triggers: 'IUD', background_run_days: 'IU', runs: 'IU', chores: 'IU', wake_command_results: 'IU', profiles: 'IU', profile_facts: 'IUD',
    owner_dms: 'ID', relay_grants: 'IUD', tool_approvals: 'IU', machine_slots: 'IUD', run_launches: 'IUD', user_locks: 'IU',
  },
  worker: {
    usage_events: 'I', users: 'UD', bots: 'IU', chores: 'U', runs: 'IU', threads: 'U', surface_events: 'D', connect_links: 'ID',
    relay_grants: 'IUD', connection_secrets: 'UD', machine_slots: 'IUD', run_launches: 'ID',
    user_locks: 'IU', triggers: 'U', background_run_days: 'IU', profile_facts: 'IUD', profiles: 'IU', tool_approvals: 'IUD',
    owner_dms: 'ID', connections: 'UD',
  },
};
// What the gateway, the program that listens to the outside, can read: these tables, and of most only the columns its own statements name.
// A table or column that is not here is not readable, so a new one is not until somebody writes it down. It has none of the approval or
// grant tables (a press goes through tool_approval_press), no connection, session, secret or usage table, no hash of a sign-in link and
// nothing of a run's text. PostgreSQL also wants SELECT on a column that only appears in a WHERE, a SET or an ON CONFLICT.
// The defaults for new tables that the layout takes back are those of this schema, set by the role that applies it. Nothing here sets others;
// on a database set up elsewhere, look first for defaults without a schema or of another creator (pg_default_acl).
const READS = {
  gateway: {
    users: ['id', 'claude_signed_in', 'login_expired_at', 'sandbox_id', 'deleting_at', 'time_zone'],
    identities: ['user_id', 'surface', 'workspace_id', 'external_user_id', 'created_at'],
    bots: ['id', 'user_id', 'name', 'job', 'display_name', 'avatar_id', 'avatar_png', 'ready_at', 'created_at', 'deleted_at'],
    bot_discord_apps: ['bot_id', 'user_id', 'app_id', 'bot_user_id', 'version', 'status', 'sync_profile', 'synced_name', 'synced_avatar'],
    surface_events: ['dedupe_key', 'answer', 'user_id', 'created_at'],
    threads: ['surface', 'workspace_id', 'channel_id', 'thread_id', 'user_id', 'bot_id', 'session_id'],
    runs: ['id', 'user_id', 'bot_id', 'trigger_id', 'trigger_kind', 'reply_to', 'status', 'created_at', 'finished_at', 'claim_id', 'lease_until', 'wake_state'],
    owner_dms: ['user_id', 'surface', 'workspace_id', 'external_user_id', 'channel_id', 'app', 'verif'],
    connect_links: ['expires_at'],
    live_sessions: ['id', 'claim', 'session', 'resuming_ms'],
    triggers: ['id', 'bot_id', 'kind', 'spec', 'enabled', 'next_run_at', 'created_at'],
    wake_command_results: ['user_id', 'request_id', 'result'],
    profile_facts: ['id', 'user_id', 'bot_id', 'status', 'text', 'fingerprint', 'created_at', 'decided_at'],
    profiles: ['user_id', 'rev', 'removed_rev', 'saved_facts', 'saved_bytes'],
  },
};
// The other two read everything but these: tables whose rows they have no business seeing. (Secrets tables only hold vault names, never tokens.)
const NO_READ = {
  web: [],
  worker: ['web_sessions', 'oauth_states'],
};
// UPDATE on named columns only. The gateway locks the owner row (FOR NO KEY UPDATE, FOR SHARE) to serialise admissions and keep the
// account-deletion fence, and PostgreSQL needs UPDATE on one column for either lock; created_at is the one column that means nothing.
const COLUMN_UPDATES = { gateway: { users: ['created_at'] }, web: {}, worker: {} };

// Sequences a trigger on a table the program writes takes a value from. Never discord_app_generation: only the routines below take one.
const SEQUENCE_USAGE = { web: ['connections_gen_seq', 'bot_connections_gen_seq'], worker: ['connections_gen_seq', 'bot_connections_gen_seq'], gateway: [] };

/** What the gateway may read: table -> its columns, always by name. Nothing else. */
export const GATEWAY_READS = Object.freeze(READS.gateway);

/** Tables each program may INSERT, UPDATE or DELETE on (some by named column only). */
export const RUNTIME_WRITES = Object.freeze(Object.fromEntries(SERVICES.map((s) => [s, Object.freeze([...new Set([...Object.keys(GRANTS[s]), ...Object.keys(COLUMN_UPDATES[s])])].sort())])));

// The typed routines (SECURITY DEFINER, static SQL, search path pinned, no PUBLIC execute) through which the Discord own-app tables are
// written: no program has INSERT, UPDATE or DELETE on bot_discord_apps or discord_secrets. signature -> programs that may execute it.
export const RUNTIME_ROUTINES = Object.freeze({
  'discord_apps_drop(uuid, uuid)': ['web', 'worker'],
  'discord_secret_reserve(uuid, uuid, text, integer)': ['web'],
  'discord_secret_reserve(uuid, uuid, text)': ['web'], // for the image before 0026, which a failed update goes back to
  'discord_secret_abandon(uuid, text)': ['web'],
  'discord_secrets_close(uuid, integer)': ['web', 'worker'],
  'discord_secrets_close_user(uuid)': ['worker'],
  'discord_secrets_finish(uuid, text[])': ['web', 'worker'],
  'discord_app_attach(uuid, uuid, text, text, text, boolean, integer)': ['web'],
  'discord_app_sync_profile(uuid, uuid, boolean)': ['web'],
  'discord_app_mark_broken(uuid, integer)': ['gateway'],
  'discord_app_mark_told(uuid, integer)': ['gateway'],
  'discord_app_synced_avatar(uuid, integer, text)': ['gateway'],
  'discord_app_synced_name(uuid, integer, text)': ['gateway'],
  'discord_app_sync_note(uuid, integer, text)': ['gateway'],
  'tool_approval_press(uuid, uuid, boolean, text, text, text, text, text)': ['gateway'],
});

/** The one way the gateway reaches an approval: the owner's press on the card that was sent for it. Migration 0028. */
export function toolApprovalPressSql() {
  return `-- A press on a tool card, in one call. It counts only from the owner, on the message, service, workspace and person the card was sent
-- to, while that is still their recorded direct message, and while the approval is pending and in time. made: this press decided. Otherwise
-- what the approval came to, for the same person on the same card; no row for anybody else. Never the call, its text or its grant.
CREATE FUNCTION tool_approval_press(p_user uuid, p_approval uuid, p_yes boolean, p_surface text, p_workspace text, p_actor text, p_channel text, p_message text)
RETURNS TABLE (status text, outcome text, made boolean) LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
  RETURN QUERY UPDATE tool_approvals a SET status = CASE WHEN p_yes THEN 'approved' ELSE 'declined' END, decided_at = now()
    WHERE a.id = p_approval AND a.user_id = p_user AND a.status = 'pending' AND a.expires_at > now()
      AND a.card_surface = p_surface AND a.card_workspace = p_workspace AND a.card_actor = p_actor
      AND a.card_ref->>'channelId' = p_channel AND a.card_ref->>'messageId' = p_message
      AND EXISTS (SELECT 1 FROM owner_dms d WHERE d.user_id = a.user_id AND d.surface = a.card_surface AND d.workspace_id = a.card_workspace
        AND d.external_user_id = a.card_actor AND d.channel_id = a.card_ref->>'channelId' AND d.verif = a.card_dm)
    RETURNING a.status, NULL::text, true;
  IF FOUND THEN RETURN; END IF;
  RETURN QUERY SELECT CASE WHEN a.status = 'approved' AND a.expires_at < now() THEN 'expired' ELSE a.status END, a.outcome, false FROM tool_approvals a
    WHERE a.id = p_approval AND a.user_id = p_user AND a.card_surface = p_surface AND a.card_workspace = p_workspace AND a.card_actor = p_actor
      AND a.card_ref->>'channelId' = p_channel AND a.card_ref->>'messageId' = p_message;
END
$f$;
`;
}

const PRIV = { I: 'INSERT', U: 'UPDATE', D: 'DELETE' };
const lit = (value) => `'${String(value).replaceAll("'", "''")}'`;

/**
 * The SQL that puts the role layout in place in the current schema, safe to run twice: create the roles if missing, take every right
 * from PUBLIC and the roles (also what new tables would be given), then give each role exactly what is above. Run by the admin login, by migrations 0025 and 0026 and again after a
 * restore (pg_restore --no-owner --no-privileges drops the privileges, not the roles).
 */
export function runtimeLayoutSql() {
  const lines = [];
  for (const service of SERVICES) {
    const role = lit(RUNTIME_ROLES[service]);
    lines.push(`  EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I', s, ${role});`);
    for (const [table, columns] of Object.entries(READS[service] ?? {})) {
      lines.push(`  EXECUTE format('GRANT SELECT (${columns.join(', ')}) ON %I.%I TO %I', s, ${lit(table)}, ${role});`);
    }
    if (!READS[service]) {
      lines.push(`  FOR t IN SELECT c.relname FROM pg_class c WHERE c.relnamespace = s::regnamespace AND c.relkind IN ('r', 'p') AND c.relname NOT LIKE 'slack\\_managed\\_%' AND c.relname <> ALL (ARRAY[${NO_READ[service].map(lit).join(', ')}]::text[]) LOOP`);
      lines.push(`    EXECUTE format('GRANT SELECT ON %I.%I TO %I', s, t, ${role});`);
      lines.push('  END LOOP;');
    }
    for (const [table, privs] of Object.entries(GRANTS[service])) {
      const allowed = [...privs].map((p) => PRIV[p]);
      const update = allowed.includes('UPDATE');
      for (const privilege of allowed.filter((p) => p !== 'UPDATE')) lines.push(`  EXECUTE format('GRANT ${privilege} ON %I.%I TO %I', s, ${lit(table)}, ${role});`);
      if (update) lines.push(`  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, ${lit(table)}, ${role});`);
      if (allowed.includes('INSERT')) {
        lines.push(`  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, ${lit(table)})::regclass AND d.deptype IN ('a', 'i') LOOP`);
        lines.push(`    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, ${role});`);
        lines.push('  END LOOP;');
      }
    }
    for (const [table, columns] of Object.entries(COLUMN_UPDATES[service])) {
      lines.push(`  EXECUTE format('GRANT UPDATE (${columns.map(() => '%I').join(', ')}) ON %I.%I TO %I', ${columns.map(lit).join(', ')}, s, ${lit(table)}, ${role});`);
    }
    for (const sequence of SEQUENCE_USAGE[service]) {
      lines.push(`  IF to_regclass(format('%I.%I', s, ${lit(sequence)})) IS NOT NULL THEN EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, ${lit(sequence)}, ${role}); END IF;`);
    }
  }
  const roles = SERVICES.map((s) => lit(RUNTIME_ROLES[s])).join(', ');
  return `DO $layout$
DECLARE
  s text := current_schema();
  r text;
  t text;
  q text;
BEGIN
  FOREACH r IN ARRAY ARRAY[${roles}] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS', r);
    END IF;
    EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM %I', s, r);
    EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM %I', s, r);
    EXECUTE format('REVOKE ALL ON SCHEMA %I FROM %I', s, r);
    EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON TABLES FROM %I', s, r);
    EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON SEQUENCES FROM %I', s, r);
  END LOOP;
  EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM PUBLIC', s);
  EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM PUBLIC', s);
  EXECUTE format('REVOKE CREATE ON SCHEMA %I FROM PUBLIC', s);
  EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON TABLES FROM PUBLIC', s);
  EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON SEQUENCES FROM PUBLIC', s);
${lines.join('\n')}
${routineLines().join('\n')}
END
$layout$;
`;
}

function routineLines() {
  const out = [];
  for (const [signature, services] of Object.entries(RUNTIME_ROUTINES)) {
    const name = signature.slice(0, signature.indexOf('('));
    const args = signature.slice(signature.indexOf('(') + 1, -1);
    out.push(`  EXECUTE format('ALTER FUNCTION %I.${name}(${args}) SET search_path = pg_catalog, %I, pg_temp', s, s);`);
    out.push(`  EXECUTE format('REVOKE ALL ON FUNCTION %I.${name}(${args}) FROM PUBLIC', s);`);
    for (const service of services) out.push(`  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.${name}(${args}) TO %I', s, ${lit(RUNTIME_ROLES[service])});`);
  }
  return out;
}

/** Put the role layout back: after a restore, and safe to run again. Run by the admin login, before any program connects. */
export async function applyRuntimeLayout(db) {
  await db.exec(runtimeLayoutSql());
}

// One query, no schema names. The login must be the physical login (session_user = current_user), with no elevated attribute, an
// effective member (membership and inherited privileges) of its service's role and of no other role, owning nothing (relations,
// functions, types, schemas, the database) and holding no direct grant of its own on any relation, column, function, schema or the
// database: everything it can do comes through its one group role. $2, when given, is the one login name the launcher issued.
export const RUNTIME_LOGIN_CHECK = `WITH me AS (SELECT oid FROM pg_roles WHERE rolname = session_user)
SELECT
  EXISTS (SELECT 1 FROM pg_roles r WHERE r.rolname = session_user AND NOT r.rolsuper AND NOT r.rolcreaterole AND NOT r.rolcreatedb
    AND NOT r.rolbypassrls AND NOT r.rolreplication AND r.rolcanlogin)
  AND session_user = current_user
  AND ($2::text IS NULL OR session_user = $2::text)
  AND pg_has_role(session_user, $1, 'MEMBER') AND pg_has_role(session_user, $1, 'USAGE')
  AND NOT EXISTS (SELECT 1 FROM pg_roles o WHERE o.rolname NOT IN (session_user, $1) AND pg_has_role(session_user, o.oid, 'MEMBER'))
  AND NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.relowner = (SELECT oid FROM me))
  AND NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.proowner = (SELECT oid FROM me))
  AND NOT EXISTS (SELECT 1 FROM pg_type t WHERE t.typowner = (SELECT oid FROM me) AND t.typrelid = 0)
  AND NOT EXISTS (SELECT 1 FROM pg_namespace n WHERE n.nspowner = (SELECT oid FROM me))
  AND NOT EXISTS (SELECT 1 FROM pg_database d WHERE d.datdba = (SELECT oid FROM me))
  AND NOT EXISTS (SELECT 1 FROM pg_class c, aclexplode(c.relacl) x WHERE x.grantee = (SELECT oid FROM me))
  AND NOT EXISTS (SELECT 1 FROM pg_attribute t, aclexplode(t.attacl) x WHERE x.grantee = (SELECT oid FROM me))
  AND NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) x WHERE x.grantee = (SELECT oid FROM me))
  AND NOT EXISTS (SELECT 1 FROM pg_namespace n, aclexplode(n.nspacl) x WHERE x.grantee = (SELECT oid FROM me))
  AND NOT EXISTS (SELECT 1 FROM pg_database d, aclexplode(d.datacl) x WHERE x.grantee = (SELECT oid FROM me))
  AS ok`;

/**
 * A program calls this before it serves, and does not serve if it throws: its login must be exactly its service's runtime login.
 * With `login`, it must also be the one login the launcher issued for this launch (not another login for the same service).
 * @param {{ query: Function }} db  @param {'gateway'|'web'|'worker'} service  @param {string} [login]
 */
export async function requireRuntimeLogin(db, service, login) {
  const role = RUNTIME_ROLES[service];
  if (!role) throw new Error(`unknown runtime service ${String(service)}`);
  const { rows } = await db.query(RUNTIME_LOGIN_CHECK, [role, login ?? null]);
  if (rows[0]?.ok !== true) throw Object.assign(new Error(`this database login is not an isolated ${role} runtime login`), { code: 'DB_RUNTIME_LOGIN' });
}

/**
 * The routines that write the Discord own-app tables. They take typed arguments and check them
 * here, not in the program: the database picks the generation, builds every vault name itself and ties it to its owner, bot and app. Created by the admin
 * login (their owner), in migrations 0025 and 0026. runtimeLayoutSql() pins each one's search path and grants EXECUTE to the right programs only.
 */
export function runtimeRoutinesSql() {
  return `-- Unlinks. The bot's count of unlinks goes up first: discord_app_attach holds the count's row while it checks it, so an attach is
-- either finished here already (and its app is unlinked below) or comes after, finds another count and does nothing. That holds
-- whether or not the bot has an app now, and whether or not the unlinked row has been cleaned up.
CREATE FUNCTION discord_apps_drop(p_user uuid, p_bot uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
  INSERT INTO discord_unlinks AS u (bot_id, n) SELECT b.id, 1 FROM bots b WHERE b.user_id = p_user AND (p_bot IS NULL OR b.id = p_bot) ORDER BY b.id
    ON CONFLICT (bot_id) DO UPDATE SET n = u.n + 1;
  WITH retire AS (
    UPDATE discord_secrets s SET state = 'retired' FROM bot_discord_apps b
     WHERE b.user_id = p_user AND (p_bot IS NULL OR b.bot_id = p_bot) AND b.status <> 'disabled' AND s.state = 'active' AND s.user_id = p_user
       AND s.ref = 'discord/' || b.user_id || '/' || b.bot_id || '/' || b.app_id || '/' || b.version RETURNING 1)
  UPDATE bot_discord_apps SET status = 'disabled', version = nextval('discord_app_generation'), updated_at = now()
   WHERE user_id = p_user AND ((p_bot IS NULL AND status <> 'disabled') OR bot_id = p_bot);
END
$f$;

-- The database allocates the generation and binds the reservation: the name is built here from the owner, bot, app and the generation
-- taken here, the owner and bot must exist and belong together, and the generation on record now (none: no app yet) is kept with the
-- reservation, for attach to check. p_unlinks is the bot's count of unlinks (discord_unlinks, 0 without a row) that the save read before it
-- did anything else; it is kept too, and the count gets its row here, for attach to hold. No row comes back when the owner is going, the bot is not theirs, or the bot was unlinked since the save began.
CREATE FUNCTION discord_secret_reserve(p_user uuid, p_bot uuid, p_app text, p_unlinks integer) RETURNS TABLE (gen integer, ref text)
LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE g integer; r text; w integer;
BEGIN
  PERFORM 1 FROM bots b JOIN users u ON u.id = b.user_id
   WHERE b.id = p_bot AND b.user_id = p_user AND b.deleted_at IS NULL AND u.deleting_at IS NULL FOR SHARE OF u;
  IF NOT FOUND THEN RETURN; END IF;
  INSERT INTO discord_unlinks (bot_id, n) VALUES (p_bot, 0) ON CONFLICT (bot_id) DO NOTHING;
  PERFORM 1 FROM discord_unlinks c WHERE c.bot_id = p_bot AND c.n = p_unlinks;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT a.version INTO w FROM bot_discord_apps a WHERE a.bot_id = p_bot AND a.user_id = p_user;
  g := nextval('discord_app_generation');
  r := 'discord/' || p_user || '/' || p_bot || '/' || p_app || '/' || g;
  INSERT INTO discord_secrets (ref, user_id, state, replaces, unlinks) VALUES (r, p_user, 'pending', w, p_unlinks);
  RETURN QUERY SELECT g, r;
END
$f$;

-- The same for a program that does not pass the count (the image before migration 0026, after a failed update went back to it): the
-- count is read here, so its saves work, and an unlink after the reservation ends them.
CREATE FUNCTION discord_secret_reserve(p_user uuid, p_bot uuid, p_app text) RETURNS TABLE (gen integer, ref text) LANGUAGE sql SECURITY DEFINER AS $f$
  SELECT r.gen, r.ref FROM discord_secret_reserve(p_user, p_bot, p_app, coalesce((SELECT c.n FROM discord_unlinks c WHERE c.bot_id = p_bot), 0)) r;
$f$;

CREATE FUNCTION discord_secret_abandon(p_user uuid, p_ref text) RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$
  UPDATE discord_secrets SET state = 'abandoned' WHERE ref = p_ref AND user_id = p_user AND state = 'pending';
$f$;

CREATE FUNCTION discord_secrets_close(p_user uuid, p_pending_ms integer) RETURNS TABLE (ref text, user_id uuid) LANGUAGE sql SECURITY DEFINER AS $f$
  UPDATE discord_secrets s SET closed = true WHERE (p_user IS NULL OR s.user_id = p_user)
    AND NOT EXISTS (SELECT 1 FROM bot_discord_apps b WHERE b.status <> 'disabled' AND s.ref = 'discord/' || b.user_id || '/' || b.bot_id || '/' || b.app_id || '/' || b.version)
    AND (s.state IN ('abandoned', 'retired') OR (s.state = 'pending' AND s.created_at < now() - p_pending_ms * interval '1 millisecond')
      OR (s.state = 'active' AND s.created_at < now() - interval '1 day'))
    RETURNING s.ref, s.user_id;
$f$;

CREATE FUNCTION discord_secrets_close_user(p_user uuid) RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$
  UPDATE discord_secrets SET closed = true WHERE user_id = p_user;
$f$;

-- Deletes only names that are already closed (and, given an owner, only that owner's), and disabled apps.
CREATE FUNCTION discord_secrets_finish(p_user uuid, p_refs text[]) RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$
  WITH gone AS (DELETE FROM discord_secrets WHERE ref = ANY (p_refs) AND closed AND (p_user IS NULL OR user_id = p_user) RETURNING 1)
  DELETE FROM bot_discord_apps WHERE status = 'disabled' AND (p_user IS NULL OR user_id = p_user);
$f$;

-- The name of the new token is derived here from the owner, bot, app and generation (it must be the pending, open name that
-- discord_secret_reserve made for this owner). The generation it may replace is the one kept with that reservation, and the name it
-- replaces is derived from the row being replaced: the caller passes neither. The count of unlinks is held from its check to the
-- end, so no unlink comes in between (see discord_apps_drop).
CREATE FUNCTION discord_app_attach(p_bot uuid, p_user uuid, p_app_id text, p_bot_user_id text, p_name text, p_public boolean,
  p_gen integer) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE
  n integer;
  seen integer;
  began integer;
  new_ref text := 'discord/' || p_user || '/' || p_bot || '/' || p_app_id || '/' || p_gen;
BEGIN
  SELECT s.replaces, s.unlinks INTO seen, began FROM discord_secrets s WHERE s.ref = new_ref AND s.user_id = p_user AND s.state = 'pending' AND NOT s.closed FOR UPDATE;
  IF NOT FOUND THEN RETURN 0; END IF;
  PERFORM 1 FROM discord_unlinks c WHERE c.bot_id = p_bot AND c.n = began FOR SHARE;
  IF NOT FOUND THEN RETURN 0; END IF;
  IF seen IS NOT NULL THEN
    WITH prev AS (SELECT 'discord/' || user_id || '/' || bot_id || '/' || app_id || '/' || version AS ref FROM bot_discord_apps
          WHERE bot_id = p_bot AND user_id = p_user AND version = seen),
      done AS (UPDATE bot_discord_apps SET app_id = p_app_id, bot_user_id = p_bot_user_id, app_name = p_name, is_public = p_public, status = 'ok', told = false, sync_note = NULL,
          sync_profile = CASE WHEN app_id = p_app_id AND status <> 'disabled' THEN sync_profile ELSE false END,
          synced_name = CASE WHEN app_id = p_app_id THEN synced_name END, synced_avatar = CASE WHEN app_id = p_app_id THEN synced_avatar END,
          version = p_gen, updated_at = now() WHERE bot_id = p_bot AND user_id = p_user AND version = seen AND p_gen > seen
          AND EXISTS (SELECT 1 FROM users WHERE id = p_user AND deleting_at IS NULL) RETURNING 1),
      claim AS (UPDATE discord_secrets SET state = 'active' WHERE ref = new_ref AND user_id = p_user AND EXISTS (SELECT 1 FROM done)),
      old AS (UPDATE discord_secrets SET state = 'retired' WHERE user_id = p_user AND ref = (SELECT ref FROM prev) AND ref <> new_ref AND EXISTS (SELECT 1 FROM done) RETURNING 1)
    SELECT count(*)::int INTO n FROM done;
  ELSE
    WITH done AS (INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, is_public, version)
          SELECT b.id, b.user_id, p_app_id, p_bot_user_id, p_name, p_public, p_gen FROM bots b JOIN users u ON u.id = b.user_id
          WHERE b.id = p_bot AND b.user_id = p_user AND b.deleted_at IS NULL AND u.deleting_at IS NULL
          ON CONFLICT (bot_id) DO NOTHING RETURNING 1),
      claim AS (UPDATE discord_secrets SET state = 'active' WHERE ref = new_ref AND user_id = p_user AND EXISTS (SELECT 1 FROM done))
    SELECT count(*)::int INTO n FROM done;
  END IF;
  RETURN n;
END
$f$;

CREATE FUNCTION discord_app_sync_profile(p_user uuid, p_bot uuid, p_on boolean) RETURNS integer LANGUAGE sql SECURITY DEFINER AS $f$
  WITH changed AS (
    UPDATE bot_discord_apps SET sync_profile = p_on, sync_note = NULL, updated_at = now()
     WHERE bot_id = p_bot AND user_id = p_user AND status <> 'disabled' RETURNING 1)
  SELECT count(*)::int FROM changed;
$f$;

-- What the gateway reports about an app it runs, each only for the generation it was running (an unlink or a new token moves it on).
CREATE FUNCTION discord_app_mark_broken(p_bot uuid, p_gen integer) RETURNS SETOF uuid LANGUAGE sql SECURITY DEFINER AS $f$
  UPDATE bot_discord_apps SET status = 'broken', updated_at = now() WHERE bot_id = p_bot AND version = p_gen AND status = 'ok' RETURNING user_id;
$f$;

CREATE FUNCTION discord_app_mark_told(p_bot uuid, p_gen integer) RETURNS SETOF uuid LANGUAGE sql SECURITY DEFINER AS $f$
  UPDATE bot_discord_apps SET told = true WHERE bot_id = p_bot AND version = p_gen AND NOT told RETURNING user_id;
$f$;

CREATE FUNCTION discord_app_synced_avatar(p_bot uuid, p_gen integer, p_value text) RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$
  UPDATE bot_discord_apps SET synced_avatar = p_value WHERE bot_id = p_bot AND version = p_gen;
$f$;

CREATE FUNCTION discord_app_synced_name(p_bot uuid, p_gen integer, p_value text) RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$
  UPDATE bot_discord_apps SET synced_name = p_value WHERE bot_id = p_bot AND version = p_gen;
$f$;

CREATE FUNCTION discord_app_sync_note(p_bot uuid, p_gen integer, p_note text) RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$
  UPDATE bot_discord_apps SET sync_note = p_note WHERE bot_id = p_bot AND version = p_gen;
$f$;
`;
}
