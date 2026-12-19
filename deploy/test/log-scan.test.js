// The diagnose log tail (archil.js) passes through this scan before an operator prints it.
import assert from 'node:assert/strict';
import test from 'node:test';
import { scrubbedTail } from '../log-scan.js';

test('secret-shaped values, addresses and control characters never pass; hex IDs, paths and codes do', () => {
  const secrets = [
    'postgres://archie:pw-secret@db.internal:5432/archie', 'xoxb-1111-2222-abcdEFGH', 'xapp-1-A111-222-abc',
    'sk-ant-api03-abcdefghijklmnopqrstuv', 'ghp_abcdefghijklmnopqrstuvwxyz0123', 'eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl',
    'https://bucket.s3.amazonaws.com/x?X-Amz-Signature=deadbeef', 'Bearer abcdefghijklmnop', 'ARCHIL_API_KEY=key-1234567890',
    'password: hunter2hunter2', 'c2VjcmV0c2VjcmV0c2VjcmV0c2VjcmV0MTIzNDU2Nzg=', '10.1.2.3:5432', 'db-1.internal.example:5432',
  ];
  const { lines, redacted } = scrubbedTail(secrets.map((s) => `x ${s} y`).join('\n'));
  assert.equal(redacted, secrets.length);
  for (const [n, line] of lines.entries()) assert.ok(!line.includes(secrets[n]), line);
  assert.doesNotMatch(lines.join('\n'), /pw-secret|hunter2|xoxb-1111|deadbeef|1234567890|10\.1\.2\.3/);

  const kept = ['release 157db070af6366550bc784f8eb517446c09805cfbe4e1f89a90c2d9d1a7a0e79',
    'start: pre-migration backup taken (1 pending, 2048 bytes)', 'read /mnt/archil/backups/pre-157db070af636655/complete.json',
    'Pre-migration backup failed (ERROR, pg_dump exit 1, version-mismatch); nothing was migrated'];
  assert.deepEqual(scrubbedTail(kept.join('\n')), { lines: kept, redacted: 0 });
  assert.deepEqual(scrubbedTail('\u001b[2Jred\u0007').lines, ['?[2Jred?']);
});

test('only the last lines, each cut to a readable length', () => {
  const text = Array.from({ length: 250 }, (_, n) => `line ${n}`).join('\n');
  const { lines } = scrubbedTail(`${text}\n`, 200);
  assert.equal(lines.length, 200);
  assert.deepEqual([lines[0], lines.at(-1)], ['line 50', 'line 249']);
  assert.equal(scrubbedTail('a '.repeat(500)).lines[0].length, 401);
});

test('one line holding a database address with a password, a Slack token and a base64 vault key loses all three', () => {
  const key = 'MDEyMzQ1Njc4OWFiY2RlZmdoaWprbG1ub3BxcnN0dXY=';
  assert.equal(key.length, 44);
  const line = `start: postgres://archie:pw-secret@db.internal:5432/archie token xoxb-1111-2222-abcdEFGH vault ${key} done`;
  const { lines, redacted } = scrubbedTail(line);
  assert.equal(redacted, 1); // counted per line
  assert.equal(lines[0], 'start: [redacted] token [redacted] vault [redacted] done');
  assert.doesNotMatch(lines[0], /pw-secret|db\.internal|xoxb-|MDEyMzQ1/);
});
