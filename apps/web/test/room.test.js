// Setting up someone's machine while as many run as may.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { migrateUp } from '@archie/db';
import { MachineLimitError } from '@archie/provision';
import { openTestDb } from '../../../packages/db/test/helpers.js';
import { createOnboarding } from '../src/index.js';

const until = async (ok) => { for (let i = 0; i < 500; i++) { if (await ok()) return; await new Promise((r) => { setTimeout(r, 10); }); } throw new Error('never happened'); };

test('no room for another machine: setup waits and goes on by itself; anything else says so', async (t) => {
  const db = await openTestDb();
  t.after(() => db.close());
  await migrateUp(db);
  const { rows: [{ id }] } = await db.query('INSERT INTO users DEFAULT VALUES RETURNING id');
  let room = false;
  let asked = 0;
  const provisioner = { approved: true, provisionUser: async () => { asked++; if (!room) throw new MachineLimitError('full'); }, makeBot: async () => { throw new MachineLimitError('full'); } };
  const o = createOnboarding({ db, provisioner, vault: null, roomMs: 5 });
  assert.equal((await o.state(id)).waiting, false);
  const made = o.startMachine(id);
  await until(() => asked > 2);
  const s = await o.state(id);
  assert.deepEqual([s.machine, s.waiting], ['starting', true]);
  room = true;
  await made;
  assert.deepEqual([(await o.state(id)).waiting, (await o.state(id)).machine === 'failed'], [false, false]);
  await db.query("UPDATE users SET sandbox_id = 's', home_disk_id = 'h', profile_disk_id = 'p' WHERE id = $1", [id]);
  await assert.rejects(o.createBot(id, { name: 'notes', job: 'x' }), (e) => e.code === 'no_room' && e.cause instanceof MachineLimitError);
});
