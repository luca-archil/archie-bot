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
    surface_events: 'ID', runs: 'IU', chores: 'I', threads: 'IU', live_sessions: 'IUD', owner_dms: 'IU', triggers: 'IUD',
    wake_command_results: 'IU', tool_approvals: 'U', relay_grants: 'U', profile_facts: 'IUD', profiles: 'IU',
    bot_discord_apps: 'U',
  },
  web: {
    bots: 'IU', bot_connections: 'IUD', connections: 'IUD', connection_secrets: 'IUD', connect_links: 'IUD',
    gateway_copy_ack: 'IUD', identities: 'IU', oauth_states: 'IUD', users: 'IU', web_sessions: 'IUD',
    triggers: 'IUD', background_run_days: 'IU', runs: 'IU', chores: 'IU', wake_command_results: 'IU', profiles: 'IU', profile_facts: 'IUD',
    owner_dms: 'ID', relay_grants: 'IUD', tool_approvals: 'IU', machine_slots: 'IUD', run_launches: 'IUD', user_locks: 'IU',
  },
  worker: {
    usage_events: 'I', users: 'UD', bots: 'U', chores: 'U', runs: 'IU', threads: 'U', surface_events: 'D', connect_links: 'D',
    relay_grants: 'IUD', connection_secrets: 'UD', machine_slots: 'IUD', run_launches: 'ID',
    user_locks: 'IU', triggers: 'U', background_run_days: 'IU', profile_facts: 'IUD', profiles: 'IU', tool_approvals: 'IU',
    owner_dms: 'ID', connections: 'U',
  },
};
// What a program cannot read: tables whose rows it has no business seeing. (Secrets tables only hold vault names, never tokens.)
const NO_READ = {
  gateway: ['connection_secrets', 'discord_secrets', 'gateway_copy_ack', 'web_sessions', 'oauth_states'],
  web: [],
  worker: ['web_sessions', 'oauth_states'],
};
// Never changed by any runtime login: who owns an app, and which Discord generation is current (the generation, app and bot user
// are changed only inside the typed routines below). The gateway only reports on its apps, so its UPDATE is column by column.
const BOT_DISCORD_APP_FENCED = ['bot_id', 'user_id', 'version', 'app_id', 'bot_user_id'];
const SEQUENCE_USAGE = { web: ['discord_app_generation', 'connections_gen_seq', 'bot_connections_gen_seq'], worker: ['connections_gen_seq', 'bot_connections_gen_seq'], gateway: [] };

/** Tables each program may INSERT, UPDATE or DELETE on. */
export const RUNTIME_WRITES = Object.freeze(Object.fromEntries(SERVICES.map((s) => [s, Object.freeze(Object.keys(GRANTS[s]).sort())])));

// The typed routines (SECURITY DEFINER, static SQL, search path pinned, no PUBLIC execute) through which the Discord own-app
// tables are written: no program has INSERT, UPDATE or DELETE on bot_discord_apps or discord_secrets (except the gateway's
// column-by-column status reports). name(args) -> programs that may execute it.
export const RUNTIME_ROUTINES = Object.freeze({
  'discord_apps_drop(uuid, uuid)': ['web', 'worker'],
  'discord_secret_reserve(uuid, text)': ['web'],
  'discord_secret_abandon(text)': ['web'],
  'discord_secrets_close(uuid, integer)': ['web', 'worker'],
  'discord_secrets_close_user(uuid)': ['worker'],
  'discord_secrets_finish(uuid, text[])': ['web', 'worker'],
  'discord_app_attach(uuid, uuid, text, text, text, boolean, integer, integer, text, text)': ['web'],
  'discord_app_sync_profile(uuid, uuid, boolean)': ['web'],
});

const PRIV = { I: 'INSERT', U: 'UPDATE', D: 'DELETE' };
const lit = (value) => `'${String(value).replaceAll("'", "''")}'`;

/**
 * The SQL that puts the role layout in place in the current schema, safe to run twice: create the roles if missing, take every right
 * from PUBLIC and the roles, then give each role exactly what is above. Run by the admin login, by migration 0025 and again after a
 * restore (pg_restore --no-owner --no-privileges drops the privileges, not the roles).
 */
export function runtimeLayoutSql() {
  const lines = [];
  for (const service of SERVICES) {
    const role = lit(RUNTIME_ROLES[service]);
    lines.push(`  EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I', s, ${role});`);
    lines.push(`  FOR t IN SELECT c.relname FROM pg_class c WHERE c.relnamespace = s::regnamespace AND c.relkind IN ('r', 'p') AND c.relname NOT LIKE 'slack\\_managed\\_%' AND c.relname <> ALL (ARRAY[${NO_READ[service].map(lit).join(', ')}]::text[]) LOOP`);
    lines.push(`    EXECUTE format('GRANT SELECT ON %I.%I TO %I', s, t, ${role});`);
    lines.push('  END LOOP;');
    for (const [table, privs] of Object.entries(GRANTS[service])) {
      const allowed = [...privs].map((p) => PRIV[p]);
      let update = allowed.includes('UPDATE');
      for (const privilege of allowed.filter((p) => p !== 'UPDATE')) lines.push(`  EXECUTE format('GRANT ${privilege} ON %I.%I TO %I', s, ${lit(table)}, ${role});`);
      if (update && table === 'bot_discord_apps') {
        const closed = new Set(BOT_DISCORD_APP_FENCED);
        lines.push(`  EXECUTE format('GRANT UPDATE (%s) ON %I.%I TO %I', (SELECT string_agg(quote_ident(a.attname), ', ') FROM pg_attribute a WHERE a.attrelid = format('%I.%I', s, ${lit(table)})::regclass AND a.attnum > 0 AND NOT a.attisdropped AND a.attname NOT IN (${[...closed].map(lit).join(', ')})), s, ${lit(table)}, ${role});`);
      } else if (update) {
        lines.push(`  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, ${lit(table)}, ${role});`);
      }
      if (allowed.includes('INSERT')) {
        lines.push(`  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, ${lit(table)})::regclass AND d.deptype IN ('a', 'i') LOOP`);
        lines.push(`    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, ${role});`);
        lines.push('  END LOOP;');
      }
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
  END LOOP;
  EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM PUBLIC', s);
  EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM PUBLIC', s);
  EXECUTE format('REVOKE CREATE ON SCHEMA %I FROM PUBLIC', s);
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

// One query, no schema names: the login must be the physical login, with no elevated attribute, and a member (direct or through
// another role) of its service's role and of nothing else.
export const RUNTIME_LOGIN_CHECK = `SELECT
  (SELECT count(*) FROM pg_roles r WHERE r.rolname = session_user AND NOT r.rolsuper AND NOT r.rolcreaterole AND NOT r.rolcreatedb
    AND NOT r.rolbypassrls AND NOT r.rolreplication AND r.rolcanlogin) = 1
  AND session_user = current_user
  AND pg_has_role(session_user, $1, 'MEMBER')
  AND NOT EXISTS (SELECT 1 FROM pg_roles o WHERE o.rolname NOT IN (session_user, $1) AND pg_has_role(session_user, o.oid, 'MEMBER'))
  AND NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.relowner = (SELECT oid FROM pg_roles WHERE rolname = session_user))
  AS ok`;

/**
 * A program calls this before it serves, and does not serve if it throws: its login must be exactly its service's runtime login.
 * @param {{ query: Function }} db  @param {'gateway'|'web'|'worker'} service
 */
export async function requireRuntimeLogin(db, service) {
  const role = RUNTIME_ROLES[service];
  if (!role) throw new Error(`unknown runtime service ${String(service)}`);
  const { rows } = await db.query(RUNTIME_LOGIN_CHECK, [role]);
  if (rows[0]?.ok !== true) throw Object.assign(new Error(`this database login is not an isolated ${role} runtime login`), { code: 'DB_RUNTIME_LOGIN' });
}

/**
 * The routines that write the Discord own-app tables. Each is the exact statement the web or worker program ran before, with typed
 * arguments, so behaviour is the same; what changes is that the program no longer has any right to those tables. Created by the admin
 * login (their owner), in migration 0025. runtimeLayoutSql() pins each one's search path and grants EXECUTE to the right programs only.
 */
export function runtimeRoutinesSql() {
  return `CREATE FUNCTION discord_apps_drop(p_user uuid, p_bot uuid) RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$
  WITH retire AS (
    UPDATE discord_secrets s SET state = 'retired' FROM bot_discord_apps b
     WHERE b.user_id = p_user AND (p_bot IS NULL OR b.bot_id = p_bot) AND b.status <> 'disabled' AND s.state = 'active'
       AND s.ref = 'discord/' || b.user_id || '/' || b.bot_id || '/' || b.app_id || '/' || b.version RETURNING 1)
  UPDATE bot_discord_apps SET status = 'disabled', version = nextval('discord_app_generation'), updated_at = now()
   WHERE user_id = p_user AND ((p_bot IS NULL AND status <> 'disabled') OR bot_id = p_bot);
$f$;

CREATE FUNCTION discord_secret_reserve(p_user uuid, p_ref text) RETURNS boolean LANGUAGE sql SECURITY DEFINER AS $f$
  WITH saved AS (
    INSERT INTO discord_secrets (ref, user_id, state) SELECT p_ref, id, 'pending' FROM users WHERE id = p_user AND deleting_at IS NULL FOR SHARE RETURNING 1)
  SELECT EXISTS (SELECT 1 FROM saved);
$f$;

CREATE FUNCTION discord_secret_abandon(p_ref text) RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$
  UPDATE discord_secrets SET state = 'abandoned' WHERE ref = p_ref;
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

CREATE FUNCTION discord_secrets_finish(p_user uuid, p_refs text[]) RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$
  WITH gone AS (DELETE FROM discord_secrets WHERE ref = ANY (p_refs) AND closed RETURNING 1)
  DELETE FROM bot_discord_apps WHERE status = 'disabled' AND (p_user IS NULL OR user_id = p_user);
$f$;

CREATE FUNCTION discord_app_attach(p_bot uuid, p_user uuid, p_app_id text, p_bot_user_id text, p_name text, p_public boolean,
  p_gen integer, p_was integer, p_ref text, p_old_ref text) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE n integer;
BEGIN
  IF p_was IS NOT NULL THEN
    WITH lock AS (SELECT 1 FROM discord_secrets WHERE ref = p_ref AND state = 'pending' AND NOT closed FOR UPDATE),
      done AS (UPDATE bot_discord_apps SET app_id = p_app_id, bot_user_id = p_bot_user_id, app_name = p_name, is_public = p_public, status = 'ok', told = false, sync_note = NULL,
          sync_profile = CASE WHEN app_id = p_app_id AND status <> 'disabled' THEN sync_profile ELSE false END,
          synced_name = CASE WHEN app_id = p_app_id THEN synced_name END, synced_avatar = CASE WHEN app_id = p_app_id THEN synced_avatar END,
          version = p_gen, updated_at = now() WHERE bot_id = p_bot AND user_id = p_user AND version = p_was
          AND EXISTS (SELECT 1 FROM lock) AND EXISTS (SELECT 1 FROM users WHERE id = p_user AND deleting_at IS NULL) RETURNING 1),
      claim AS (UPDATE discord_secrets SET state = 'active' WHERE ref = p_ref AND EXISTS (SELECT 1 FROM done)),
      old AS (UPDATE discord_secrets SET state = 'retired' WHERE ref = p_old_ref AND EXISTS (SELECT 1 FROM done) RETURNING 1)
    SELECT count(*)::int INTO n FROM done;
  ELSE
    WITH lock AS (SELECT 1 FROM discord_secrets WHERE ref = p_ref AND state = 'pending' AND NOT closed FOR UPDATE),
      done AS (INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, is_public, version)
          SELECT b.id, b.user_id, p_app_id, p_bot_user_id, p_name, p_public, p_gen FROM bots b JOIN users u ON u.id = b.user_id
          WHERE b.id = p_bot AND b.user_id = p_user AND b.deleted_at IS NULL AND u.deleting_at IS NULL
          AND EXISTS (SELECT 1 FROM lock) ON CONFLICT (bot_id) DO NOTHING RETURNING 1),
      claim AS (UPDATE discord_secrets SET state = 'active' WHERE ref = p_ref AND EXISTS (SELECT 1 FROM done)),
      old AS (UPDATE discord_secrets SET state = 'retired' WHERE ref = p_old_ref AND EXISTS (SELECT 1 FROM done) RETURNING 1)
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
`;
}
