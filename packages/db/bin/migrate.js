#!/usr/bin/env node
// Usage: migrate.js up | status | down [--steps N | --all]
import { loadConfig } from '@archie/core';
import { connect, dbError, migrateUp, migrateDown, listMigrations, appliedVersions } from '@archie/db';
import { parseMigrateArgs } from '../src/cli-args.js';

let args;
try {
  args = parseMigrateArgs(process.argv.slice(2)); // before connecting: bad args never touch the database
} catch (err) {
  console.error(err.message);
  process.exit(2);
}

const { databaseUrl } = loadConfig();
let db;
try {
  db = await connect(databaseUrl);
  if (args.cmd === 'up') {
    const applied = await migrateUp(db);
    console.log(applied.length ? `applied: ${applied.join(', ')}` : 'up to date');
  } else if (args.cmd === 'down') {
    const reverted = await migrateDown(db, { steps: args.steps });
    console.log(reverted.length ? `reverted: ${reverted.join(', ')}` : 'nothing to revert');
  } else {
    const done = new Set(await appliedVersions(db));
    for (const m of await listMigrations()) console.log(`${done.has(m.version) ? '[x]' : '[ ]'} ${m.version}_${m.name}`);
  }
} catch (err) {
  console.error('migration failed', JSON.stringify(dbError(err)));
  process.exitCode = 1;
} finally {
  await db?.close();
}
