// Who may use archie is in the database: the settings let nobody in, and the owner changes the list from a DM, with a new sign-in each time.
import assert from 'node:assert/strict';
import { before, after } from 'node:test';
import { startPeople } from '@archie/db';
import { startWorld } from './app.js';
import { playIn, scenario } from './pieces.js';

let w;
playIn(() => w);
const list = (generation) => (db, slack) => startPeople(db, { owner: 'slack:U1', workspaceId: slack.teamId, app: slack.appId, generation });
// U2 is on the settings' lists, which no longer count.
before(async () => { w = await startWorld({ people: ['slack:U2'], env: { ARCHIE_PEOPLE_LIST: 'database' }, prepare: list('one') }); });
after(() => w?.close());

/** Opens the owner's link, signs in as `user` and says yes to what the page shows. @returns what it showed */
async function change(text, user = 'U1') {
  const browser = w.browser();
  const proposal = /#people=(\S+)/.exec(text)?.[1] ?? assert.fail(`no link: ${text}`);
  const { url } = await browser.post('/api/people/start', { proposal });
  const state = new URL(url).searchParams.get('state');
  const back = await browser.get(`/auth/callback?code=code.${w.slack.teamId}.${user}&state=${encodeURIComponent(state)}`);
  if (back.headers.get('location') !== '/#people') return null;
  const shown = await (await browser.get('/api/people')).json();
  await browser.post('/api/people', { id: shown.id });
  return shown;
}
const invited = /only for people who were invited/;

scenario('the owner starts alone, adds somebody, confirms the list, and takes them off again', {}, async () => {
  await w.say('U2', 'hi', invited);
  const hello = await w.say('U1', 'hi', /#connect=/);
  await w.openLink(w.browser(), hello.text, { user: 'U1' }); // the commands are for an owner who has connected once
  // To anybody else the command does not exist.
  assert.doesNotMatch(await w.command('U2', 'allow slack:U3') ?? '', /#people=/);

  const asked = async (text) => {
    const from = w.slack.messages.length;
    await w.deliver(w.slack.dmFrom('U1', `archie ${text}`));
    return (await w.heard('DU1', /#people=/, { from })).text;
  };
  const adding = await asked('allow slack:U3');
  assert.equal(await change(adding, 'U2'), null, 'signed in as somebody else');
  await change(await asked('allow slack:U3'));
  await w.say('U3', 'hi', invited); // on the list, which is held until the owner has confirmed the whole of it
  await change(await asked('people'));
  await w.say('U3', 'hi', /#connect=/);
  await w.say('U2', 'hi', invited);

  await change(await asked('remove slack:U3'));
  await w.say('U3', 'hello again', invited);

  // The same database under another restore id: held again, whoever is on it.
  await change(await asked('allow slack:U3'));
  await w.say('U3', 'and again', /#connect=/);
  await w.stop();
  await list('two')(w.db, w.slack);
  await w.start();
  await w.say('U3', 'after a restore', invited);
});
