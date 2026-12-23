// For the image check (.github/workflows/archil-image.yml), which mounts this file into the built image: what the image's own code does
// for an own Discord app when it is given exactly what one of the running programs was given. That (/proc/<pid>/environ) comes in on stdin.
// Not part of the image. `rights` and `listen` run in containers of their own.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { loadConfig, ownAppsOn } from '@archie/core';
import { connect } from '@archie/db';
import { tokenName } from '@archie/discord';

export const TOKEN = 'made-up-token';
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
  /** worker: an answer that has to go out through the app. */
  send: (user, bot) => asProgram(async ({ discordVault }, db) => {
    const { ownSurfaces } = await import('../../apps/worker/src/own-surfaces.js');
    const surfaceOf = ownSurfaces({ db, vault: ownAppsOn(process.env) ? discordVault : null, surfaces: {} });
    return await surfaceOf({ via: `discord:${APP.appId}`, surface: 'discord', userId: user, botId: bot, gen: APP.gen }) ? 'can send' : 'cannot send';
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
  given();
  const { createMachines } = await import('../../apps/web/src/machines.js');
  const db = await connect(process.env.DATABASE_URL);
  try { return await work(await createMachines({ config: loadConfig(process.env), env: process.env, db, log: () => {} }), db); } finally { await db.close(); }
}

const [mode, ...rest] = process.argv.slice(2);
const said = await modes[mode](...rest);
if (said !== undefined) { console.log(said); process.exit(0); }
