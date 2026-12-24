import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseMigrateArgs } from '../src/cli-args.js';

test('parseMigrateArgs: valid forms', () => {
  assert.deepEqual(parseMigrateArgs(['up']), { cmd: 'up' });
  assert.deepEqual(parseMigrateArgs(['status']), { cmd: 'status' });
  assert.deepEqual(parseMigrateArgs(['down']), { cmd: 'down', steps: 1 });
  assert.deepEqual(parseMigrateArgs(['down', '--steps', '3']), { cmd: 'down', steps: 3 });
  assert.deepEqual(parseMigrateArgs(['down', '--all']), { cmd: 'down', steps: Infinity });
});

test('parseMigrateArgs: rejects anything ambiguous', () => {
  const bad = [
    [[], /missing command/],
    [['sideways'], /unknown command/],
    [['up', '--all'], /takes no arguments/],
    [['status', 'x'], /takes no arguments/],
    [['down', '--al'], /unknown argument "--al"/],
    [['down', '--steps'], /needs a value/],
    [['down', '--steps', 'Infinity'], /positive integer/],
    [['down', '--steps', '0'], /positive integer/],
    [['down', '--steps', '-1'], /positive integer/],
    [['down', '--steps', '1.5'], /positive integer/],
    [['down', '--steps', '1e3'], /positive integer/],
    [['down', '--steps', '99999999999999999999'], /positive integer/],
    [['down', '--steps', '2', '--all'], /not both/],
    [['down', '--steps', '1', '--steps', '2'], /twice/],
    [['down', '--all', '--all'], /twice/],
    [['down', '2'], /unknown argument/],
  ];
  for (const [argv, re] of bad) assert.throws(() => parseMigrateArgs(argv), re, argv.join(' '));
});

test('migrate says what to do when no database answers, and shows no password', () => {
  // Port 1: nothing listens there.
  const { status, stderr } = spawnSync(process.execPath, [fileURLToPath(new URL('../bin/migrate.js', import.meta.url)), 'up'],
    { encoding: 'utf8', env: { PATH: process.env.PATH, DATABASE_URL: 'postgres://archie:pw-secret@127.0.0.1:1/archie' } });
  assert.equal(status, 1);
  assert.match(stderr, /npm run setup/);
  assert.match(stderr, /npm run db:up/);
  assert.ok(!stderr.includes('pw-secret'));
});
