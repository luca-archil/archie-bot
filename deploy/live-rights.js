// What the running programs' own database logins can really do, asked of the server by the operator on its own admin connection
// (switch-logins.js rights). Effective rights, so what PUBLIC or a role membership gives counts like a grant. It must be exactly what the
// layout gives (packages/db/src/runtime.js): a right too many opens something, one too few means that this is not the layout we tested.
// Nothing is changed: it runs in a read-only transaction. Asked for by Red Team before the Discord key goes in (plan/own-app-release.md).
import { RUNTIME_RIGHTS, RUNTIME_ROLES, RUNTIME_ROUTINES } from '@archie/db';
import { refuse } from './runtime-logins.js';

const grantable = (list) => [...list, ...list.map((p) => `${p} WITH GRANT OPTION`)]; // a program that may hand a right on opens it to another
const quoted = (list) => `ARRAY[${list.map((p) => `'${p}'`).join(', ')}]`;
const PRIV = { I: 'INSERT', U: 'UPDATE', D: 'DELETE' };

const SYSTEM = "n.nspname IN ('pg_catalog', 'information_schema') OR n.nspname ~ '^pg_(toast|temp_|toast_temp_)'";
// $1 is the login's name everywhere, and every query answers with what is wrong or, for the lists, with what the login has.
const LOGIN = `SELECT 1 FROM pg_roles r WHERE r.rolname IN ($1, $2) AND (r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolbypassrls OR r.rolreplication
  OR r.rolcanlogin <> (r.rolname = $1))`;
// Exactly one membership, inherited and with no right to hand it on, and nothing above the group role.
const MEMBER = `SELECT 1 WHERE NOT pg_has_role($1, $2, 'USAGE') OR pg_has_role($1, $2, 'MEMBER WITH ADMIN OPTION')
  OR EXISTS (SELECT 1 FROM pg_roles o WHERE o.rolname NOT IN ($1, $2) AND pg_has_role($1, o.oid, 'MEMBER'))`;
// In any database of the server: pg_shdepend is shared.
const OWNER = "SELECT 1 FROM pg_shdepend d WHERE d.refclassid = 'pg_authid'::regclass AND d.deptype = 'o' AND d.refobjid IN (SELECT oid FROM pg_roles WHERE rolname IN ($1, $2)) LIMIT 1";
const TABLES = `SELECT n.nspname = current_schema() AS here, c.relname AS name, c.relkind AS kind, array(SELECT p FROM unnest($2::text[]) p WHERE has_table_privilege($1, c.oid, p)) AS has
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND NOT (${SYSTEM})`;
const COLUMNS = `SELECT n.nspname = current_schema() AS here, c.relname AS name, a.attname AS col, array(SELECT p FROM unnest(${quoted(grantable(['SELECT', 'INSERT', 'UPDATE', 'REFERENCES']))}) p WHERE has_column_privilege($1, c.oid, a.attnum, p)) AS has
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid AND NOT a.attisdropped
  WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND NOT (${SYSTEM})`; // also the system columns: xmin and ctid come with a whole table only
const SEQUENCES = `SELECT n.nspname = current_schema() AS here, c.relname AS name, array(SELECT p FROM unnest(${quoted(grantable(['USAGE', 'SELECT', 'UPDATE']))}) p WHERE has_sequence_privilege($1, c.oid, p)) AS has,
  (SELECT t.relname FROM pg_depend d JOIN pg_class t ON t.oid = d.refobjid AND t.relnamespace = c.relnamespace WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.refclassid = 'pg_class'::regclass AND d.deptype IN ('a', 'i') LIMIT 1) AS owner
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind = 'S' AND NOT (${SYSTEM})`;
const SCHEMA = `SELECT 1 FROM pg_namespace n WHERE has_schema_privilege($1, n.oid, 'CREATE, USAGE WITH GRANT OPTION') OR (n.nspname = current_schema() AND NOT has_schema_privilege($1, n.oid, 'USAGE')) LIMIT 1`;
const DATABASE = "SELECT 1 WHERE has_database_privilege($1, current_database(), 'CREATE, CONNECT WITH GRANT OPTION, TEMPORARY WITH GRANT OPTION')";
// A routine of ours that runs with its caller's rights gives nobody more. One that runs with its owner's rights must be on the list, and one
// in another language than SQL or PL/pgSQL (an extension's) can do things that no right on a table speaks of.
const ROUTINES = `WITH listed AS (SELECT s, to_regprocedure(quote_ident(current_schema()) || '.' || s) AS f FROM unnest($2::text[]) s)
  SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace JOIN pg_language l ON l.oid = p.prolang
  WHERE NOT (${SYSTEM}) AND (p.prosecdef OR l.lanname NOT IN ('sql', 'plpgsql')) AND has_function_privilege($1, p.oid, 'EXECUTE') AND p.oid NOT IN (SELECT f FROM listed WHERE f IS NOT NULL)
  UNION ALL SELECT 1 FROM pg_proc p WHERE has_function_privilege($1, p.oid, 'EXECUTE WITH GRANT OPTION')
  UNION ALL SELECT 1 FROM listed WHERE f IS NULL OR NOT has_function_privilege($1, f, 'EXECUTE') LIMIT 1`;
// PostgreSQL keeps the rights its own objects were made with (pg_init_privs). What it did not open to PUBLIC then (password hashes, files of
// the server, large objects, other sessions) must not be open to a program, and nothing of its own may be written, but pg_settings.
const SYSTEM_OBJECTS = `SELECT 1 FROM pg_init_privs i JOIN pg_proc p ON i.classoid = 'pg_proc'::regclass AND p.oid = i.objoid
    WHERE i.privtype = 'i' AND has_function_privilege($1, p.oid, 'EXECUTE') AND NOT EXISTS (SELECT 1 FROM aclexplode(i.initprivs) x WHERE x.grantee = 0 AND x.privilege_type = 'EXECUTE')
  UNION ALL SELECT 1 FROM pg_init_privs i JOIN pg_class c ON i.classoid = 'pg_class'::regclass AND c.oid = i.objoid
    WHERE i.privtype = 'i' AND i.objsubid = 0 AND has_table_privilege($1, c.oid, 'SELECT') AND NOT EXISTS (SELECT 1 FROM aclexplode(i.initprivs) x WHERE x.grantee = 0 AND x.privilege_type = 'SELECT')
  UNION ALL SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname IN ('pg_catalog', 'information_schema') AND c.relkind IN ('r', 'v')
    AND (has_table_privilege($1, c.oid, 'INSERT, DELETE, TRUNCATE, TRIGGER, SELECT WITH GRANT OPTION') OR (c.relname <> 'pg_settings' AND has_any_column_privilege($1, c.oid, 'INSERT, UPDATE')) OR has_any_column_privilege($1, c.oid, 'SELECT WITH GRANT OPTION, UPDATE WITH GRANT OPTION')) LIMIT 1`;
// A right to set one of the server's guarded settings, such as the one that turns triggers off (PostgreSQL 15 and later keep them here).
const PARAMETERS = "SELECT 1 FROM pg_parameter_acl WHERE has_parameter_privilege($1, parname, 'SET, ALTER SYSTEM') LIMIT 1";

const same = (has, wants) => has.length === wants.length && wants.every((p) => has.includes(p));

/** What the layout gives a program, by table, column and sequence of this schema. */
export function expected(service) {
  const { writes, reads, noRead, columnUpdates, sequences } = RUNTIME_RIGHTS;
  const readable = (table, kind) => !reads[service] && ['r', 'p'].includes(kind) && !table.startsWith('slack_managed_') && !noRead[service].includes(table);
  const onTable = (table) => [...(writes[service][table] ?? '')].map((p) => PRIV[p]);
  return {
    table: (table, kind) => [...(readable(table, kind) ? ['SELECT'] : []), ...onTable(table)],
    // A right on the whole table is one on every column of it.
    column: (table, column, kind) => [
      ...(readable(table, kind) || (reads[service] && Object.hasOwn(reads[service], table) && reads[service][table].includes(column)) ? ['SELECT'] : []),
      ...onTable(table).filter((p) => p !== 'DELETE'),
      ...(!onTable(table).includes('UPDATE') && Object.hasOwn(columnUpdates[service], table) && columnUpdates[service][table].includes(column) ? ['UPDATE'] : []),
    ],
    sequence: (name, owner) => (sequences[service].includes(name) || (owner && onTable(owner).includes('INSERT')) ? ['USAGE'] : []),
    routines: Object.entries(RUNTIME_ROUTINES).filter(([, services]) => services.includes(service)).map(([signature]) => signature),
    /** Every table and column the layout names, which must all be there. */
    named: [...Object.keys(writes[service]), ...Object.entries({ ...reads[service] }).flatMap(([t, cs]) => cs.map((c) => `${t}.${c}`)), ...Object.entries(columnUpdates[service]).flatMap(([t, cs]) => cs.map((c) => `${t}.${c}`))],
  };
}

/** Throws RIGHTS_DIFFER, with the program and the part, unless each login can do exactly what its program's layout says. logins: { gateway, web, worker }. */
export async function checkRights(db, logins) {
  await db.transaction(async ({ query }) => {
    await query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    const { rows: [{ version }] } = await query("SELECT current_setting('server_version_num')::int AS version");
    // MAINTAIN is new in 17.
    const onTables = grantable( ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', ...(version >= 170000 ? ['MAINTAIN'] : [])]);
    for (const [service, role] of Object.entries(RUNTIME_ROLES)) {
      const login = logins[service];
      const differs = (part) => Object.assign(refuse('RIGHTS_DIFFER', 'a program\'s login can do something else than its layout says'), { service, part });
      const none = async (part, sql, values = [login]) => { if ((await query(sql, values)).rows.length) throw differs(part); };
      const wants = expected(service);
      await none('login', LOGIN, [login, role]);
      await none('member', MEMBER, [login, role]);
      await none('owner', OWNER, [login, role]);
      const tables = (await query(TABLES, [login, onTables])).rows;
      const kinds = new Map(tables.filter((r) => r.here).map((r) => [r.name, r.kind]));
      const columns = (await query(COLUMNS, [login])).rows;
      const there = new Set([...kinds.keys(), ...columns.filter((r) => r.here).map((r) => `${r.name}.${r.col}`)]);
      for (const { here, name, kind, has } of tables) if (!same(has, here ? wants.table(name, kind) : [])) throw differs('table');
      for (const { here, name, col, has } of columns) if (!same(has, here ? wants.column(name, col, kinds.get(name)) : [])) throw differs('column');
      if (!wants.named.every((name) => there.has(name))) throw differs('table');
      for (const { here, name, has, owner } of (await query(SEQUENCES, [login])).rows) if (!same(has, here ? wants.sequence(name, owner) : [])) throw differs('sequence');
      await none('schema', SCHEMA);
      await none('database', DATABASE);
      await none('routine', ROUTINES, [login, wants.routines]);
      await none('system', SYSTEM_OBJECTS);
      if (version >= 150000) await none('parameter', PARAMETERS);
    }
  });
}

/** Whether the tables that only an own Discord app fills hold anything. An older database may not have them all. */
export async function ownAppRows(db) {
  for (const table of ['bot_discord_apps', 'discord_secrets', 'gateway_copy_ack']) {
    const { rows: [{ there }] } = await db.query("SELECT to_regclass(quote_ident(current_schema()) || '.' || $1) IS NOT NULL AS there", [table]);
    if (there && (await db.query(`SELECT 1 FROM ${table} LIMIT 1`)).rows.length) return true;
  }
  return false;
}
