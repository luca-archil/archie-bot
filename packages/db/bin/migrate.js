#!/usr/bin/env node
// Usage: migrate.js up | down [--steps N | --all] | status
import { loadConfig } from '@archie/core';
import { connect, migrateUp, migrateDown, listMigrations, appliedVersions } from '@archie/db';

const [cmd = 'up', ...rest] = process.argv.slice(2);
const flag = (name) => rest.includes(name);
const stepsIdx = rest.indexOf('--steps');
const steps = flag('--all') ? Infinity : stepsIdx >= 0 ? Number(rest[stepsIdx + 1]) : 1;

const { databaseUrl } = loadConfig();
const db = await connect(databaseUrl);
try {
  if (cmd === 'up') {
    const applied = await migrateUp(db);
    console.log(applied.length ? `applied: ${applied.join(', ')}` : 'up to date');
  } else if (cmd === 'down') {
    if (!(steps === Infinity || (Number.isInteger(steps) && steps > 0))) throw new Error('--steps needs a positive integer');
    const reverted = await migrateDown(db, { steps });
    console.log(reverted.length ? `reverted: ${reverted.join(', ')}` : 'nothing to revert');
  } else if (cmd === 'status') {
    const done = new Set(await appliedVersions(db));
    for (const m of await listMigrations()) console.log(`${done.has(m.version) ? '[x]' : '[ ]'} ${m.version}_${m.name}`);
  } else {
    throw new Error(`unknown command "${cmd}" (use up, down or status)`);
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  await db.close();
}
