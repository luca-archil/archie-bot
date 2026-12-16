// The Claude sign-in runs out and the person doesn't get to the link within its 15 minutes: the next message brings another.
import { before, after } from 'node:test';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { startWorld } from './app.js';
import { playIn, scenario } from './pieces.js';

let w;
playIn(() => w);
before(async () => { w = await startWorld({ people: ['slack:U1'] }); });
after(() => w?.close());

scenario('the sign-in link ran out before they used it: writing again brings a new one', {}, async () => {
  await w.signUp('U1');
  await w.newBot('U1', 'notes', 'Keep notes');
  await rm(path.join((await w.disks('U1')).home, '.claude', '.credentials.json'));
  let from = w.slack.messages.length;
  await w.deliver(w.slack.dmFrom('U1', 'notes one'));
  await w.heard('DU1', /expired/, { from });
  await w.deliver(w.slack.dmFrom('U1', 'notes two'));
  await w.heard('DU1', /#connect=/, { from });
  // Sixteen minutes go by.
  const ago = "interval '16 minutes'";
  await w.db.query(`UPDATE connect_links SET expires_at = expires_at - ${ago}, created_at = created_at - ${ago}`);
  const { rows } = await w.db.query("SELECT column_name AS name FROM information_schema.columns WHERE table_name = 'users' AND column_name IN ('login_expired_at', 'login_noticed_at', 'claude_checked_at')");
  for (const { name } of rows) await w.db.query(`UPDATE users SET ${name} = ${name} - ${ago}`);
  from = w.slack.messages.length;
  await w.deliver(w.slack.dmFrom('U1', 'notes three'));
  await w.heard('DU1', /#connect=/, { from });
});
