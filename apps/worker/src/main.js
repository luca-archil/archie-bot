import { loadConfig, createPush, pushKeys, accessChecks, ownAppsOn, stopWithLauncher, cgroupFields, memoryView } from '@archie/core';
import { connectRuntime, createPeople, dbError, requireRuntimeLogin } from '@archie/db';
import { createDiscord } from '@archie/discord';
import { createSlack } from '@archie/slack';
import { safeFetch } from '@archie/connectors';
import { createMachines } from '@archie/web';
import { createPageChat } from '@archie/web/page-chat';
import { createWorker } from './worker.js';

stopWithLauncher();
const config = loadConfig();
const { env } = process;
const log = (event, fields = {}) => console.log(['worker:', event, ...Object.entries(fields).map(([k, v]) => `${k}=${v}`)].join(' '));
log('cgroup', cgroupFields()); // read-only: where this process sits and its memory and process numbers
log('memory-view', memoryView()); // read-only: which memory limit files this container shows (names and yes/no only)
const { appId, teamId } = config.slack;
// Each chat service that is set up. A new one is one line here.
const surfaces = {};
let may; // who may use archie: known once the database is, before any work is taken
if (appId && teamId && env.SLACK_BOT_TOKEN) surfaces.slack = createSlack({ appId, teamId, allowed: (who) => may.allowed(who), botToken: env.SLACK_BOT_TOKEN, log });
if (config.discord.appId && env.DISCORD_BOT_TOKEN) surfaces.discord = createDiscord({ appId: config.discord.appId, botToken: env.DISCORD_BOT_TOKEN });
// Set by the launcher once each program has its own database login (phase A of the scoped logins): then this program refuses any other login.
const scopedLogins = process.env.ARCHIE_RUNTIME_LOGINS === 'on';
// The one login the launcher issued to this program for this launch. A login for the same service from another launch is refused too.
const runtimeLogin = process.env.ARCHIE_RUNTIME_LOGIN;
if (scopedLogins && !runtimeLogin) {
  log('database login refused', { error: 'ARCHIE_RUNTIME_LOGIN is not set' });
  process.exit(1);
}
const db = await connectRuntime(config.databaseUrl, {
  service: scopedLogins ? 'worker' : undefined, login: scopedLogins ? runtimeLogin : undefined,
  defaultMax: 5,
  onIdleError: (err) => log('database connection lost', dbError(err)),
}).catch((err) => {
  log('database unavailable', dbError(err));
  process.exit(1);
});
if (db && scopedLogins) await requireRuntimeLogin(db, 'worker', runtimeLogin).catch((err) => {
  log('database login refused', dbError(err));
  process.exit(1);
});
const people = config.peopleInDatabase ? createPeople(db) : null;
may = accessChecks(config, people);
if (config.pageChat && people) surfaces.web = createPageChat({ db, log });
const { provisioner, onboarding, connections, vault, discordVault, discordApps, slackApps, grants, events } = await createMachines({ config, env, db, log, people });
const push = createPush({ keys: pushKeys(env.ARCHIE_VAULT_KEY), contact: config.web.origin, fetch: safeFetch }); // notifications on phones: none without the vault key or an https address
const worker = createWorker({ push, ownApps: ownAppsOn(env), grants: env.ARCHIE_RELAY === 'on' ? grants : null, tools: connections, events, cleanTools: env.ARCHIE_RELAY === 'clean', db, log, onboarding, vault, discordVault: discordVault && { get: (n) => discordVault.get(n), delete: (n) => discordVault.delete(n) }, discordApps, slackApps, provisioner, surfaces, profileWrites: config.profileWrites, allowed: may.allowed, watchAllowed: may.watchAllowed, origin: config.web.origin ?? `http://localhost:${config.web.port}` });
if (!surfaces.slack) log('Slack is off: set SLACK_APP_ID, SLACK_TEAM_ID and SLACK_BOT_TOKEN');
if (!surfaces.discord) log('Discord is off: set DISCORD_APP_ID and DISCORD_BOT_TOKEN');
if (!config.profileWrites) log('Profile writes are off: saved facts stay on record and no suggestion cards are sent (ARCHIE_PROFILE_WRITES=on turns them on)');
await worker.start();
// When started by deploy/start.js: say now and then that this still runs and the database still answers.
if (process.send) {
  const beat = async () => {
    await db.query('SELECT 1').then(() => process.send({ up: true }), () => {});
    setTimeout(beat, 5000).unref();
  };
  await beat();
}
const keepAlive = setInterval(() => {}, 1 << 30); // also when bots are off, so a supervisor doesn't restart it
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    clearInterval(keepAlive);
    await worker.stop();
    await db.close();
    process.exit(0);
  });
}
