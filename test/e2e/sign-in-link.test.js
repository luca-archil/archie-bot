// The Claude sign-in runs out and the person doesn't get to the link within its 15 minutes: the next message shows how to get another.
import assert from 'node:assert/strict';
import { before, after } from 'node:test';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { CODE, startWorld } from './app.js';
import { playIn, scenario } from './pieces.js';

let w;
playIn(() => w);
before(async () => { w = await startWorld({ people: ['slack:U1'] }); });
after(() => w?.close());

scenario('the sign-in link ran out before they used it: writing again shows the way to a new one', {}, async () => {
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
  const { text } = await w.heard('DU1', /#connect=|\/archie sign-in/, { from });
  // Either the link itself, or the command that gives one.
  const link = /#connect=/.test(text) ? text : await w.command('U1', 'sign-in');
  const u1 = w.browser();
  await w.openLink(u1, link, { user: 'U1' });
  assert.equal((await u1.signInToClaude(CODE)).check.ok, true);
  await w.say('U1', 'notes four', /You said: four/);
});
