import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FACTS_PATTERN, pgTlsFacts } from '../pg-tls-facts.js';
import { stderrClass } from '../pg-tools.js';

const URL_ = 'postgresql://fixture:stand-in-secret@db-host.example.test:443/archie?sslmode=verify-full';
const exec = (versions) => async (_cmd, args) => {
  const v = versions[args[2]];
  if (v === undefined) throw new Error('not installed');
  return { stdout: v };
};

test('TLS facts are fixed words: versions, a bundle state, which cert env is set, the modes; nothing from the URL', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'facts-'));
  const bundle = join(dir, 'bundle.crt');
  writeFileSync(bundle, 'x');
  const facts = await pgTlsFacts({ databaseUrl: URL_, env: { SSL_CERT_DIR: '/secret/place', NODE_EXTRA_CA_CERTS: '/another/path' }, exec: exec({ libpq5: '19.1-1.pgdg13+1', libssl3t64: '3.5.1-1+deb13u1' }), bundle });
  assert.equal(facts, 'installed libpq 19.1-1.pgdg13+1; installed openssl 3.5.1-1+deb13u1; bundle ok; service certenv dir+node; sslmode verify-full; root system; port 443');
  assert.match(facts, FACTS_PATTERN);
  for (const secret of ['stand-in-secret', 'db-host', 'archie', 'fixture', '/secret/place', '/another/path']) assert.equal(facts.includes(secret), false, secret);
});

test('TLS facts: a missing bundle, no cert env, an unknown package and an odd version string are named plainly', async () => {
  const facts = await pgTlsFacts({ databaseUrl: 'postgresql://u:p@h.example.test/db', env: {}, exec: exec({ libpq5: 'bad version!' }), bundle: '/nonexistent/bundle.crt' });
  assert.equal(facts, 'installed libpq unknown; installed openssl unknown; bundle missing; service certenv none; sslmode require; root none; port other');
});

test('TLS facts: SSL_CERT_FILE says whether the file is there, never its path', async () => {
  const facts = await pgTlsFacts({ databaseUrl: URL_, env: { SSL_CERT_FILE: '/no/such/file.pem' }, exec: exec({}), bundle: '/nonexistent' });
  assert.match(facts, /service certenv file certfile missing/);
  assert.equal(facts.includes('/no/such'), false);
});

test('a client certificate demand is its own TLS class', () => {
  assert.equal(stderrClass('SSL error: tlsv13 alert certificate required'), 'client-cert');
  assert.equal(stderrClass('SSL error: certificate verify failed'), 'cert-verify');
});

const GOOD = 'installed libpq 19.1-1.pgdg13+1; installed openssl 3.5.1-1+deb13u1; bundle ok; service certenv none; sslmode verify-full; root system; port 443';

test('diagnose accepts only the complete fixed format: a forged record with a host name or a secret in any slot is refused', () => {
  assert.match(GOOD, FACTS_PATTERN);
  const forged = [
    GOOD.replace('19.1-1.pgdg13+1', 'db-host.example.test'),
    GOOD.replace('19.1-1.pgdg13+1', '10.0.0.1'),
    GOOD.replace('sslmode verify-full', 'sslmode FixtureOnly9182'),
    GOOD.replace('bundle ok', 'bundle hunter2-synthetic'),
    `${GOOD}; extra db-host.example.test`,
    `db-host.example.test; ${GOOD}`,
    GOOD.replace('port 443', 'port 5432'),
    'postgres://u:p@h/db', '/etc/ssl/certs', 'a@b', 'x'.repeat(201), '',
  ];
  for (const bad of forged) assert.doesNotMatch(bad, FACTS_PATTERN, bad);
});

test('an unrecognised sslmode in a loopback URL is never written out: it reads as other', async () => {
  const facts = await pgTlsFacts({ databaseUrl: 'postgresql://u:p@127.0.0.1:5432/db?sslmode=FixtureOnly9182', env: {}, exec: exec({}), bundle: '/nonexistent' });
  assert.match(facts, /sslmode other;/);
  assert.equal(facts.includes('FixtureOnly9182'), false);
  assert.match(facts, FACTS_PATTERN);
});

test('hosts or roles named sslkey or sslcert are not a client certificate failure', () => {
  assert.equal(stderrClass('connection to server at "sslkey.example.test" (10.0.0.1), port 5432 failed: Connection refused'), 'connect');
  assert.equal(stderrClass('FATAL:  password authentication failed for user "sslcert"'), 'auth');
  assert.equal(stderrClass('SSL error: tlsv13 alert certificate required'), 'client-cert');
  assert.equal(stderrClass('could not load private key file "x": bad'), 'client-cert');
});
