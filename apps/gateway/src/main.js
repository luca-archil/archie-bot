import { loadConfig, accessChecks, ownAppsOn, stopWithLauncher, cgroupFields, memoryView } from '@archie/core';
import { connectRuntime, createPeople, dbError, requireRuntimeLogin } from '@archie/db';
import { createDiscord } from '@archie/discord';
import { createSlack } from '@archie/slack';
import { openVault } from '@archie/web';
import { createPageChat } from '@archie/web/page-chat';
import { openProjection } from '@archie/web/projection';
import { toolsFrom } from '@archie/web/tools-here';
import { liveSession } from './live-session.js';
import { manageOwnApps } from './own-apps.js';
import { manageOwnSlackApps } from './own-slack-apps.js';
import { createRouter } from './router.js';
import { createGateway, listener } from './server.js';

stopWithLauncher();
const config = loadConfig();
const { env } = process;
const log = (event, fields = {}) => console.log(['gateway:', event, ...Object.entries(fields).map(([k, v]) => `${k}=${v}`)].join(' '));
log('cgroup', cgroupFields()); // read-only: where this process sits and its memory and process numbers
log('memory-view', memoryView()); // read-only: which memory limit files this container shows (names and yes/no only)
const { appId, teamId } = config.slack;
// Secrets are read here and nowhere else in this app. The signing secret is used to check each request, so it has to
// be the real value: a placeholder that is swapped on the way out can't work.
// Each chat service that is set up. A new one is one line here.
const surfaces = {};
let may; // who may use archie: known once the database is, before anything is received
if (appId && teamId && env.SLACK_SIGNING_SECRET && env.SLACK_BOT_TOKEN) {
  surfaces.slack = createSlack({ appId, teamId, allowed: (who) => may.allowed(who), signingSecret: env.SLACK_SIGNING_SECRET, botToken: env.SLACK_BOT_TOKEN, log });
}
if (config.discord.appId && config.discord.publicKey && env.DISCORD_BOT_TOKEN) surfaces.discord = createDiscord({ ...config.discord, botToken: env.DISCORD_BOT_TOKEN, log });
const any = Object.keys(surfaces).length > 0;
// Set by the launcher once each program has its own database login (phase A of the scoped logins): then this program refuses any other login.
const scopedLogins = process.env.ARCHIE_RUNTIME_LOGINS === 'on';
// The one login the launcher issued to this program for this launch. A login for the same service from another launch is refused too.
const runtimeLogin = process.env.ARCHIE_RUNTIME_LOGIN;
if (scopedLogins && !runtimeLogin) {
  log('database login refused', { error: 'ARCHIE_RUNTIME_LOGIN is not set' });
  process.exit(1);
}
const db = any ? await connectRuntime(config.databaseUrl, {
  service: scopedLogins ? 'gateway' : undefined, login: scopedLogins ? runtimeLogin : undefined,
  defaultMax: 5,
  onIdleError: (err) => log('database connection lost', dbError(err)),
}).catch((err) => {
  log('database unavailable', dbError(err));
  process.exit(1);
}) : null;
if (db && scopedLogins) await requireRuntimeLogin(db, 'gateway', runtimeLogin).catch((err) => {
  log('database login refused', dbError(err));
  process.exit(1);
});
may = accessChecks(config, config.peopleInDatabase ? createPeople(db) : null);
const origin = config.web.origin ?? `http://localhost:${config.web.port}`;
if (any && config.pageChat && config.peopleInDatabase && db) surfaces.web = createPageChat({ db, log });
const route = any ? createRouter({ db, surfaces, ...may, people: config.peopleInDatabase, origin, botsOn: config.archil.ready, tools: toolsFrom(env.ARCHIE_TOOLS_HERE, config.web.origin, { ownApps: ownAppsOn(env) }) }) : null;
const server = createGateway(config, { surfaces, route, log });
// Bots with their own Discord or Slack app: the gateway reads their tokens from the vault for own apps (its own key), read only, and nowhere else.
// Only when the release turns own apps on and drop.js has proved this program runs as its own user: otherwise no own app connects.
// With separate users it reads web's copy of the current tokens (apps/web/src/projection.js) and cannot read the vault at all; otherwise the vault itself.
const ownApps = any && ownAppsOn(env);
const copy = ownApps && env.ARCHIE_GATEWAY_DIR && env.ARCHIE_GATEWAY_KEY ? openProjection({ dir: `${env.ARCHIE_GATEWAY_DIR}/gateway-pub`, key: env.ARCHIE_GATEWAY_KEY }) : null;
const discordVault = copy ? null : ownApps && env.ARCHIE_DISCORD_KEY && env.ARCHIE_DISCORD_FILE ? openVault({ file: env.ARCHIE_DISCORD_FILE, key: env.ARCHIE_DISCORD_KEY }) : null;
const vault = copy ?? (discordVault && { get: (name) => discordVault.get(name) }); // read only: it can't write or delete
const own = vault ? [manageOwnApps, manageOwnSlackApps].map((manage) => manage({ db, vault, surfaces, route, log, origin, allowed: may.allowed })) : [];
for (const apps of own) apps.tick();
const stops = await Promise.all(Object.entries(surfaces).filter(([, s]) => s.listen)
  .map(([name, s]) => s.listen(listener(route, log), name === 'web' ? undefined : liveSession(db, `${name}:${config[name].appId}`))));
server.listen(config.gateway.port, config.host, () => {
  process.send?.({ up: true, port: server.address().port }); // when started by deploy/start.js
  console.log(`gateway listening on :${server.address().port}`);
  if (config.missing.length) console.log(`not configured yet: ${config.missing.join(', ')}`);
  if (!surfaces.slack) console.log('Slack is off: set SLACK_APP_ID, SLACK_TEAM_ID, SLACK_SIGNING_SECRET and SLACK_BOT_TOKEN');
  if (!surfaces.discord) console.log('Discord is off: set DISCORD_APP_ID, DISCORD_PUBLIC_KEY and DISCORD_BOT_TOKEN');
  if (any && !config.archil.ready) console.log(`archie isn't open yet: ${closedBecause(config.archil)}`);
  if (any && !config.peopleInDatabase && !config.allowed.length) console.log('nobody can use archie: list people in ARCHIE_ALLOWED_PEOPLE, like slack:U0123ABC');
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => {
  // Each stop also keeps where its connection was, for the process that comes next.
  const closed = new Promise((r) => { server.close(r); });
  Promise.allSettled([closed, ...own.map((apps) => apps.stop()), ...stops.map((stop) => stop())]).then(() => db?.close()).then(() => process.exit(0));
});

/** Every reason bots are off, so the log names exactly what is still missing. */
function closedBecause(archil) {
  const why = [];
  if (!archil.hasKey) why.push('ARCHIL_API_KEY is not set');
  if (!archil.region) why.push('ARCHIL_REGION is not set');
  if (!archil.imageId) why.push('ARCHIE_SANDBOX_IMAGE_ID is not set');
  else if (archil.imageId !== archil.gatePassedImageId) why.push('ARCHIE_SANDBOX_IMAGE_ID is not the image that passed the step 4 gate (ARCHIE_GATE_PASSED_IMAGE_ID)');
  return why.join('; ');
}
