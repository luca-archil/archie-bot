import { accessChecks, loadConfig, ownAppsOn, pushKeys, stopWithLauncher, cgroupFields, memoryView } from '@archie/core';
import { connectRuntime, createPeople, dbError, requireRuntimeLogin } from '@archie/db';
import { createHooks } from '@archie/triggers';
import { closeWithoutLink } from './access.js';
import { createMachines } from './machines.js';
import { createOAuth } from './oauth.js';
import { createOwnerSignIn } from './owner.js';
import { createPeopleChange } from './people.js';
import { createPublisher } from './projection.js';
import { createWeb } from './server.js';

stopWithLauncher();
const config = loadConfig();
const { env } = process;
const log = (event, fields = {}) => console.log(['web:', event, ...Object.entries(fields).map(([k, v]) => `${k}=${v}`)].join(' '));
log('cgroup', cgroupFields()); // read-only: where this process sits and its memory and process numbers
log('memory-view', memoryView()); // read-only: which memory limit files this container shows (names and yes/no only)
const origin = config.web.origin ?? `http://localhost:${config.web.port}`;
// Set by the launcher once each program has its own database login (phase A of the scoped logins): then this program refuses any other login.
const scopedLogins = process.env.ARCHIE_RUNTIME_LOGINS === 'on';
// The one login the launcher issued to this program for this launch. A login for the same service from another launch is refused too.
const runtimeLogin = process.env.ARCHIE_RUNTIME_LOGIN;
if (scopedLogins && !runtimeLogin) {
  log('database login refused', { error: 'ARCHIE_RUNTIME_LOGIN is not set' });
  process.exit(1);
}
const db = await connectRuntime(config.databaseUrl, {
  service: scopedLogins ? 'web' : undefined, login: scopedLogins ? runtimeLogin : undefined,
  onIdleError: (err) => log('database connection lost', dbError(err)),
}).catch((err) => {
  log('database unavailable', dbError(err));
  process.exit(1);
});
if (db && scopedLogins) await requireRuntimeLogin(db, 'web', runtimeLogin).catch((err) => {
  log('database login refused', dbError(err));
  process.exit(1);
});
const people = config.peopleInDatabase ? createPeople(db) : null;
const { vault, discordVault, provisioner, onboarding, connections, discordApps, slackApps, ownChannels, ownRules, relay, where } = await createMachines({ config, env, db, log, serves: true, people });

// The owner is on record only with the list of people in the database.
const owner = config.ownerSignIn && people ? createOwnerSignIn(db, { slackTeam: config.slack.teamId }) : null;
if (config.ownerSignIn && !people) log('ARCHIE_SIGN_IN is on, but the list of people is not in the database: signing in still takes a link');
if (config.pageChat && !people) log('ARCHIE_PAGE_CHAT is on, but the list of people is not in the database: there is no chat on the page');

// Web doesn't start with the switch off until this worked: one that was left would count once the switch is on again.
if (!owner && db) await closeWithoutLink(db).catch((err) => {
  log('ending the sign-ins without a link failed', dbError(err));
  process.exit(1);
});

const { allowed } = accessChecks(config, people);
const server = createWeb({
  db, origin, log,
  oauth: createOAuth({
    redirectUri: `${origin}/auth/callback`,
    slack: { clientId: config.slack.clientId, clientSecret: env.SLACK_CLIENT_SECRET },
    discord: { clientId: config.discord.appId, clientSecret: env.DISCORD_CLIENT_SECRET },
  }),
  onboarding, connections, discordApps, slackApps, ownChannels, ownRules, relay,
  allowed,
  people: people && createPeopleChange(db),
  owner,
  slackTeam: config.slack.teamId,
  pageChat: config.pageChat && !!people,
  hooks: config.hooks && env.ARCHIE_RELAY === 'on' ? createHooks({ db, allowed }) : null,
  events: config.events && env.ARCHIE_RELAY === 'on',
  phoneKey: origin.startsWith('https://') ? pushKeys(env.ARCHIE_VAULT_KEY)?.publicKey : null, // as in createPush(), with which the worker sends them
});
// Tokens of unlinked or replaced apps are deleted when that happens; this finishes what a crash left, and on a schedule.
const sweepApps = () => discordApps?.sweep().catch((err) => log('discord token sweep failed', dbError(err)));
sweepApps();
setInterval(sweepApps, 10 * 60_000).unref();
// Where somebody said they were before it could stay isn't used after a day; this takes it out.
const sweepWhere = () => where.sweep().catch((err) => log('deleting old places failed', dbError(err)));
sweepWhere();
setInterval(sweepWhere, 10 * 60_000).unref();
// With separate users the gateway does not read the Discord vault: it reads this copy (see projection.js). None is made while own apps are off.
const publisher = ownAppsOn(env) && env.ARCHIE_GATEWAY_DIR && env.ARCHIE_GATEWAY_KEY && discordVault ? createPublisher({ dir: `${env.ARCHIE_GATEWAY_DIR}/gateway-pub`, key: env.ARCHIE_GATEWAY_KEY, db, vault: discordVault, log }) : null;
publisher?.start();
onboarding.drawMissing().then(() => onboarding.nameDrawings()).catch((err) => log('giving bots a picture failed', dbError(err)));
server.listen(config.web.port, config.host, () => {
  process.send?.({ up: true, port: server.address().port }); // when started by deploy/start.js
  console.log(`web listening on :${server.address().port} for ${origin}`);
  if (!provisioner) console.log('machines are off: set ARCHIL_API_KEY, ARCHIL_REGION and ARCHIE_SANDBOX_IMAGE_ID');
  if (provisioner && !provisioner.approved) console.log("Claude sign-in is off: the sandbox image in use hasn't passed the step 4 gate");
  if (!vault) console.log('own API keys are off: set ARCHIE_VAULT_KEY and ARCHIE_VAULT_FILE');
});
// The gateway copy is removed before its record is, and both before the database is closed.
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { server.close(async () => { await publisher?.stop(); await db.close(); process.exit(0); }); server.closeAllConnections(); });
