// The update's backup and migrate steps fail with their own codes and a safe detail (04984d99 failed as UNCODED).
// Stand-ins only: a fake pg_dump on PATH, a refused local port, stub disks.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createMaintenance } from '../archil-maintenance.js';
import { HostingRefusal, describeFailure, failureDetail, refusal } from '../hosting-reason.js';
import { postgresTool, psqlEnv, stderrClass } from '../pg-tools.js';

const key = randomBytes(32).toString('base64');
const REFUSED = 'postgres://archie:pw-not-shown@127.0.0.1:1/archie';
const noVault = { async getObject() { const e = new Error('missing'); e.status = 404; throw e; } };

async function fakeTool(t, name, script) {
  const dir = await mkdtemp(join(tmpdir(), 'fake-pg-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, name), `#!/bin/sh\n${script}\n`);
  await chmod(join(dir, name), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${dir}:${path}`;
  t.after(() => { process.env.PATH = path; });
  return dir;
}

test('describeFailure names the step and a detail from fixed lists, never the message', () => {
  const secret = 'host db-9f3.example password=hunter2';
  const node = Object.assign(new Error(`connect ECONNREFUSED ${secret}`), { code: 'ECONNREFUSED' });
  assert.equal(describeFailure(refusal('DB_CONNECT', node)), 'Reason: DB_CONNECT (ECONNREFUSED)');
  const sql = Object.assign(new Error(`relation ${secret}`), { code: '42P01', severity: 'ERROR' });
  assert.equal(describeFailure(refusal('MIGRATE', sql)), 'Reason: MIGRATE (SQLSTATE 42P01)');
  const tool = Object.assign(new Error('pg_dump did not complete'), { toolName: 'pg_dump', toolExit: 127, toolClass: 'library' });
  assert.equal(describeFailure(refusal('PG_DUMP', tool)), 'Reason: PG_DUMP (pg_dump exit 127, library)');
  assert.equal(describeFailure(refusal('DB_CONNECT', new Error('Connection terminated due to connection timeout'))), 'Reason: DB_CONNECT (connect-timeout)');
  // Unknown codes, classes and messages give no detail.
  assert.equal(describeFailure(refusal('MIGRATE', Object.assign(new Error(secret), { code: secret }))), 'Reason: MIGRATE');
  assert.equal(failureDetail(Object.assign(new Error('x'), { toolName: 'pg_dump', toolClass: secret })), null);
  assert.equal(describeFailure(new Error(secret)), 'Reason: UNCODED');
  // An Archil answer keeps its status form, and an earlier code wins over a later wrap.
  assert.equal(describeFailure(refusal('BACKUP_WRITE', Object.assign(new Error('x'), { status: 503, code: 'service_unavailable' }))),
    'Reason: BACKUP_WRITE (HTTP 503, service_unavailable)');
  assert.equal(describeFailure(refusal('PG_DUMP', new HostingRefusal('BACKUP_CREDENTIALS'))), 'Reason: BACKUP_CREDENTIALS');
  for (const step of ['DB_CONNECT', 'BACKUP_VAULT_READ', 'BACKUP_SNAPSHOT', 'BACKUP_CREDENTIALS', 'PG_DUMP', 'BACKUP_VAULT_CHANGED', 'BACKUP_WRITE', 'MIGRATE']) {
    assert.equal(new HostingRefusal(step).reason, step);
  }
});

test('a failed tool keeps its exit code and a stderr class, and its stderr goes nowhere', async (t) => {
  await fakeTool(t, 'pg_dump', 'echo "pg_dump: symbol lookup error: pg_dump: undefined symbol: PQservice, host db-9f3.example" >&2; exit 127');
  const error = await postgresTool('pg_dump', [], REFUSED).then(() => null, (e) => e);
  assert.equal(error.message, 'pg_dump did not complete');
  assert.deepEqual([error.toolName, error.toolExit, error.toolClass], ['pg_dump', 127, 'library']);
  assert.equal(JSON.stringify(error, Object.getOwnPropertyNames(error)).includes('db-9f3'), false);
  assert.equal(describeFailure(refusal('PG_DUMP', error)), 'Reason: PG_DUMP (pg_dump exit 127, library)');

  const path = process.env.PATH;
  process.env.PATH = await mkdtemp(join(tmpdir(), 'no-pg-'));
  const missing = await postgresTool('pg_restore', [], REFUSED).then(() => null, (e) => e);
  const emptyDir = process.env.PATH;
  process.env.PATH = path;
  await rm(emptyDir, { recursive: true, force: true });
  assert.equal(failureDetail(missing), 'pg_restore, missing');
});

test('stderr classes', () => {
  const cases = {
    library: 'error while loading shared libraries: libpq.so.5: cannot open shared object file',
    'version-mismatch': 'pg_dump: error: aborting because of server version mismatch',
    'root-certificate': 'connection to server failed: root certificate file "system" does not exist',
    hostname: 'connection to server failed: server certificate for "a.example" does not match host name "b.example"',
    'cert-verify': 'connection to server failed: SSL error: certificate verify failed',
    alpn: 'connection to server failed: SSL error: tlsv1 alert no application protocol',
    protocol: 'connection to server failed: SSL error: wrong version number',
    handshake: 'connection to server failed: server closed the connection unexpectedly',
    tls: 'connection to server failed: SSL error: something unlisted',
    auth: 'connection to server failed: FATAL:  password authentication failed for user "x"',
    connect: 'connection to server at "10.0.0.1", port 5432 failed: Connection refused',
    snapshot: 'pg_dump: error: query failed: ERROR:  invalid snapshot identifier: "0000-1"',
    permission: 'pg_dump: error: query failed: ERROR:  permission denied for table x',
    other: 'something else entirely',
  };
  for (const [want, text] of Object.entries(cases)) assert.equal(stderrClass(text), want, text);
  // Review: a generic alert is not a protocol error, and alpn in a host or role name is not the alpn class.
  assert.equal(stderrClass('SSL error: tlsv1 alert internal error'), 'tls');
  assert.equal(stderrClass('SSL error: tlsv1 alert protocol version'), 'protocol');
  assert.equal(stderrClass('could not translate host name "alpn.example.test" to address: Name or service not known'), 'connect');
  assert.equal(stderrClass('FATAL:  password authentication failed for user "alpn"'), 'auth');
  assert.equal(stderrClass('SSL SYSCALL error: EOF detected'), 'handshake', 'a handshake cut short names itself even though it says SSL');
});

test('pg tools get LD_LIBRARY_PATH when the operator sets it, and nothing else new', async (t) => {
  const before = process.env.LD_LIBRARY_PATH;
  t.after(() => { if (before === undefined) delete process.env.LD_LIBRARY_PATH; else process.env.LD_LIBRARY_PATH = before; });
  delete process.env.LD_LIBRARY_PATH;
  assert.equal('LD_LIBRARY_PATH' in psqlEnv(REFUSED), false);
  process.env.LD_LIBRARY_PATH = '/opt/pg17/lib';
  assert.equal(psqlEnv(REFUSED).LD_LIBRARY_PATH, '/opt/pg17/lib');

  await fakeTool(t, 'pg_dump', 'printf "%s" "$LD_LIBRARY_PATH"');
  const dir = await mkdtemp(join(tmpdir(), 'pg-out-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await postgresTool('pg_dump', [], REFUSED, { output: createWriteStream(join(dir, 'out')) });
  assert.equal(await readFile(join(dir, 'out'), 'utf8'), '/opt/pg17/lib');
});

test('each update step fails with its own code', async () => {
  const describe = (p) => p.then(() => 'resolved', describeFailure);
  assert.equal(await describe(createMaintenance({ backupKey: '' }).backup({ data: noVault, backups: null, databaseUrl: REFUSED })), 'Reason: BACKUP_KEY');
  const broken = { async getObject() { throw new Error('socket hang up'); } };
  assert.equal(await describe(createMaintenance({ backupKey: key }).backup({ data: broken, backups: null, databaseUrl: REFUSED })), 'Reason: BACKUP_VAULT_READ');
  assert.equal(await describe(createMaintenance({ backupKey: key }).backup({ data: noVault, backups: null, databaseUrl: REFUSED })), 'Reason: DB_CONNECT (ECONNREFUSED)');
  assert.equal(await describe(createMaintenance({ backupKey: key }).migrate(REFUSED)), 'Reason: DB_CONNECT (ECONNREFUSED)');
});
