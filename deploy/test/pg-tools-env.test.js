import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OPENSSL_CONF_PATH, psqlEnv, stderrClass } from '../pg-tools.js';

// The environment pg_dump, psql and pg_restore get. Archil's Postgres (port 443) answers only a TLS handshake that
// starts at once, so every database on another machine gets direct negotiation; a local stand-in keeps libpq's default.
const REMOTE = 'postgres://app_user:pw%2Fx@db.example.test:443/appdb';
const LOCAL = 'postgres://app_user:pw@127.0.0.1:5432/appdb';
const env = (url) => psqlEnv(url);

test('a remote database with no sslmode: required TLS, direct negotiation, no root certificate', () => {
  const out = env(REMOTE);
  assert.equal(out.PGSSLMODE, 'require');
  assert.equal(out.PGSSLNEGOTIATION, 'direct');
  assert.equal('PGSSLROOTCERT' in out, false);
  assert.equal(out.PGHOST, 'db.example.test');
  assert.equal(out.PGPORT, '443');
  assert.equal(out.PGUSER, 'app_user');
  assert.equal(out.PGPASSWORD, 'pw/x', 'the password is decoded');
  assert.equal(out.PGDATABASE, 'appdb');
});

test('remote databases turn GSS encryption off, so libpq goes straight to TLS; local ones get no setting', () => {
  for (const url of [REMOTE, `${REMOTE}?sslmode=require`, `${REMOTE}?sslmode=verify-full`, 'postgres://u:p@localhost:5432/db?host=db.example.test&sslmode=require']) assert.equal(env(url).PGGSSENCMODE, 'disable', url);
  assert.equal('PGGSSENCMODE' in env(LOCAL), false);
  assert.equal('PGGSSENCMODE' in env('postgres://u:p@localhost/db'), false);
});

test('a remote database with sslmode=require: direct negotiation, no root certificate', () => {
  const out = env(`${REMOTE}?sslmode=require`);
  assert.equal(out.PGSSLMODE, 'require');
  assert.equal(out.PGSSLNEGOTIATION, 'direct');
  assert.equal('PGSSLROOTCERT' in out, false);
});

test('a remote database with sslmode=verify-full: direct negotiation and the system roots', () => {
  const out = env(`${REMOTE}?sslmode=verify-full`);
  assert.equal(out.PGSSLMODE, 'verify-full');
  assert.equal(out.PGSSLNEGOTIATION, 'direct');
  assert.equal(out.PGSSLROOTCERT, 'system');
});

test('an explicit sslrootcert is kept, with or without verify-full', () => {
  assert.equal(env(`${REMOTE}?sslmode=verify-full&sslrootcert=/etc/ca.pem`).PGSSLROOTCERT, '/etc/ca.pem');
  const out = env(`${REMOTE}?sslmode=require&sslrootcert=/etc/ca.pem`);
  assert.equal(out.PGSSLROOTCERT, '/etc/ca.pem');
  assert.equal(out.PGSSLNEGOTIATION, 'direct');
});

test('a remote URL that already says sslnegotiation=direct gives the same environment as one that does not', () => {
  assert.deepEqual(env(`${REMOTE}?sslnegotiation=direct`), env(REMOTE));
});

test('a remote URL asking for classic negotiation is refused, and the error holds no secret', () => {
  for (const value of ['postgres', 'something-else', '']) {
    assert.throws(() => env(`${REMOTE}?sslnegotiation=${value}`), (error) => {
      assert.match(error.message, /sslnegotiation must be direct/);
      assert.doesNotMatch(error.message, /pw|app_user|example\.test|appdb/);
      return true;
    });
  }
});

test('an unencrypted sslmode is still refused on a remote host, whatever the negotiation', () => {
  for (const mode of ['disable', 'allow', 'prefer']) {
    assert.throws(() => env(`${REMOTE}?sslmode=${mode}&sslnegotiation=direct`), /sslmode=/);
  }
});

test('a local database gets nothing about negotiation unless its URL names it', () => {
  const out = env(LOCAL);
  assert.equal('PGSSLNEGOTIATION' in out, false);
  assert.equal(out.PGSSLMODE, 'prefer', 'a local stand-in keeps libpq default mode');
  assert.equal(env(`${LOCAL}?sslmode=disable`).PGSSLMODE, 'disable');
  assert.equal(env('postgres://u:p@localhost/db').PGSSLNEGOTIATION, undefined);
  assert.equal(env('postgres://u:p@[::1]:5432/db').PGSSLNEGOTIATION, undefined);
});

test('a local database passes an explicit sslnegotiation through, including postgres', () => {
  assert.equal(env(`${LOCAL}?sslmode=require&sslnegotiation=direct`).PGSSLNEGOTIATION, 'direct');
  assert.equal(env(`${LOCAL}?sslnegotiation=postgres`).PGSSLNEGOTIATION, 'postgres');
});

test('a host that only looks local is treated as another machine', () => {
  // A host= parameter that is not a socket folder names the real server; the environment must not trust "localhost".
  const out = env('postgres://u:p@localhost:5432/db?host=db.example.test&sslmode=require');
  assert.equal(out.PGSSLNEGOTIATION, 'direct');
  assert.throws(() => env('postgres://u:p@localhost:5432/db?host=db.example.test&sslnegotiation=postgres'), /sslnegotiation must be direct/);
  for (const host of ['127.0.0.2', '10.0.0.5', 'localhost.example.test']) {
    assert.equal(env(`postgres://u:p@${host}/db`).PGSSLNEGOTIATION, 'direct', host);
  }
});

test('a non-postgres URL is refused', () => {
  assert.throws(() => env('mysql://u:p@db.example.test/db'), /Invalid database URL/);
});

test('the environment holds only libpq settings and the few shell values it needs', () => {
  const allowed = new Set(['PATH', 'HOME', 'LD_LIBRARY_PATH', 'PGHOST', 'PGPORT', 'PGUSER', 'PGPASSWORD', 'PGDATABASE', 'PGSSLMODE', 'PGSSLNEGOTIATION', 'PGGSSENCMODE', 'PGSSLROOTCERT', 'OPENSSL_CONF']);
  for (const url of [REMOTE, `${REMOTE}?sslmode=verify-full`, LOCAL]) {
    for (const name of Object.keys(env(url))) assert.ok(allowed.has(name), name);
  }
});

test('a database on another machine gets the fixed OpenSSL file (classic key groups only); a local one gets none', async () => {
  const { readFile } = await import('node:fs/promises');
  assert.equal(env(REMOTE).OPENSSL_CONF, OPENSSL_CONF_PATH);
  assert.equal('OPENSSL_CONF' in env(LOCAL), false);
  const text = await readFile(OPENSSL_CONF_PATH, 'utf8');
  assert.match(text, /^Groups = X25519:secp256r1$/m);
  assert.match(text, /^MinProtocol = TLSv1\.2$/m);
  assert.doesNotMatch(text, /MLKEM|kyber/i, 'no post-quantum group in the first message');
});

test('stderr classes: a cut-short handshake is its own class, and a root-certificate message still wins over tls', () => {
  assert.equal(stderrClass('connection to server at "x" (1.2.3.4), port 443 failed: server closed the connection unexpectedly'), 'handshake');
  assert.equal(stderrClass('SSL SYSCALL error: EOF detected'), 'handshake');
  assert.equal(stderrClass('connection to server at "x" failed: SSL error: unexpected eof while reading'), 'handshake', 'OpenSSL 3 wording');
  assert.equal(stderrClass('SSL error: wrong version number'), 'protocol');
  assert.equal(stderrClass('root certificate file "x" does not exist'), 'root-certificate');
  assert.equal(stderrClass('SSL error: certificate verify failed'), 'cert-verify');
  assert.equal(stderrClass('SSL error: something unlisted'), 'tls', 'a TLS message none of the finer classes names stays tls');
  assert.equal(stderrClass('password authentication failed'), 'auth');
  assert.equal(stderrClass('something unexpected'), 'other');
});
