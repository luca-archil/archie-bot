// For the image check (.github/workflows/archil-image.yml), which mounts this file into the built image: what the image's own code does
// for an own Discord app when it is given exactly what one of the running programs was given. That (/proc/<pid>/environ) comes in on stdin.
// Not part of the image. `rights` and `listen` run in containers of their own.
//
// link, save and send are this helper, not the running program: the same code, user, login and environment. One thing the environment cannot
// show is ARCHIE_ISOLATED, which drop.js sets inside the program once the launcher has found the three apart. The workflow passes it on as
// ISOLATION, straight from the health answer of that very start. What the helper sends to Discord goes to a counter of its own.
import dns from 'node:dns';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { loadConfig, ownAppsOn } from '@archie/core';
import { connect } from '@archie/db';
import { tokenName } from '@archie/discord';

const TOKEN = 'made-up-token-that-no-app-has'; // shaped like one, or it would be refused before Discord is asked
const APP = { appId: '555000000000000001', gen: 1 };

/** Prints one word on what happened; the workflow compares it. */
const modes = {
  /** Stands in for Discord: a line for every connection anyone opens. */
  listen: async () => { createServer((socket) => { console.log('connection'); socket.destroy(); }).listen(443, () => console.log('listening')); },

  /** The operator's comparison of the three logins with their layout, over the admin login; none: nothing of an own app may be stored. */
  rights: async (gateway, web, worker, none) => {
    const { checkRights, ownAppRows } = await import('../live-rights.js');
    const db = await connect(process.env.DATABASE_URL);
    try {
      await checkRights(db, { gateway, web, worker });
      return none === 'true' && await ownAppRows(db) ? 'OWN_APP_ROWS' : 'ok';
    } catch (error) { return [error.code, error.service, error.part].join(' '); } finally { await db.close(); }
  },

  /** web: a person links an app. */
  link: (user) => asProgram(async ({ discordApps }) => discordApps.set(user, 'fixture', TOKEN).then(() => 'linked', (error) => error.code ?? error.message)),
  /** web: a token as it is after a link that went well. */
  save: (user, bot) => asProgram(async ({ discordVault }) => { await discordVault.set(tokenName({ userId: user, botId: bot, ...APP }), TOKEN); return 'saved'; }),
  /** worker: an answer goes out through the app, as far as Discord's address: the workflow counts that it got there. */
  send: (user, bot) => asProgram(async ({ discordVault }, db) => {
    const { ownSurfaces } = await import('../../apps/worker/src/own-surfaces.js');
    const surfaceOf = ownSurfaces({ db, vault: ownAppsOn(process.env) ? discordVault : null, surfaces: {} });
    const surface = await surfaceOf({ via: `discord:${APP.appId}`, surface: 'discord', userId: user, botId: bot, gen: APP.gen });
    if (!surface) return 'cannot send';
    return surface.post({ channelId: '555000000000000003' }, 'An answer').then(() => 'sent', (error) => `tried to send: ${error.message}`);
  }),
  /** gateway: the app's token from web's copy. */
  copy: async (user, bot) => {
    given();
    const { openProjection } = await import('../../apps/web/src/projection.js');
    const copy = openProjection({ dir: `${process.env.ARCHIE_GATEWAY_DIR}/gateway-pub`, key: process.env.ARCHIE_GATEWAY_KEY });
    return copy.get(tokenName({ userId: user, botId: bot, ...APP })).then((token) => (token === TOKEN ? 'has the token' : 'another'), (error) => (error.name === 'ProjectionUnavailable' ? 'no copy' : error.message));
  },
};

function given() {
  const env = readFileSync(0, 'utf8').split('\0').filter(Boolean);
  if (!env.length) throw new Error('nothing was given');
  for (const name of Object.keys(process.env)) delete process.env[name];
  for (const line of env) process.env[line.slice(0, line.indexOf('='))] = line.slice(line.indexOf('=') + 1);
}
async function asProgram(work) {
  const isolation = process.env.ISOLATION;
  given();
  if (process.env.ARCHIE_ISOLATED !== undefined) throw new Error('the environment itself says that it is isolated');
  if (isolation === 'proven') process.env.ARCHIE_ISOLATED = isolation;
  const { lookup } = dns;
  dns.lookup = (host, ...rest) => lookup(host === 'discord.com' ? 'discord-of-the-helper' : host, ...rest);
  const { createMachines } = await import('../../apps/web/src/machines.js');
  const db = await connect(process.env.DATABASE_URL);
  try { return await work(await createMachines({ config: loadConfig(process.env), env: process.env, db, log: () => {} }), db); } finally { await db.close(); }
}

const [mode, ...rest] = process.argv.slice(2);
const said = await modes[mode](...rest);
if (said !== undefined) { console.log(said); process.exit(0); }
