// The parts that work on people's machines, put together from the settings. archie web and the worker share them.
import { allowList, ownAppsOn } from '@archie/core';
import { approveHook, createApprovals, createConnections, createEveryday, createGrants, createLook, createPlatform, createRelay, IN_DATABASE } from '@archie/connectors';
import { createWhere, keepUse } from '@archie/db';
import { inspectToken } from '@archie/discord';
import { inspectTokens } from '@archie/slack';
import { createArchilApi, createPgLocks, createPgRoom, createPgStore, createProvisioner } from '@archie/provision';
import { createPageFetcher } from '@archie/triggers';
import { isInvited } from './access.js';
import { createDiscordApps } from './discord-apps.js';
import { claudeKeyFrom, createOnboarding } from './onboarding.js';
import { createOwnChannels } from './own-channels.js';
import { createOwnRules } from './own-rules.js';
import { platformApps } from './platform-apps.js';
import { createSlackApps } from './slack-apps.js';
import { everydayOf, relayOf } from './tools-here.js';
import { openVault } from './vault.js';

// Set by the launcher when the programs run as separate users: the group that may read each vault file.
const groupOf = (v) => (/^\d+$/.test(v ?? '') ? Number(v) : undefined);

/**
 * Secrets come from env here and nowhere else. Each one that is unset turns off only what needs it.
 * people: createPeople(db) (@archie/db), to go by the list in the database. Without it, by the lists of the settings.
 */
export async function createMachines({ config, env, db, log, serves = false, people = null }) {
  const vault = env.ARCHIE_VAULT_KEY && env.ARCHIE_VAULT_FILE ? openVault({ file: env.ARCHIE_VAULT_FILE, key: env.ARCHIE_VAULT_KEY, group: groupOf(env.ARCHIE_VAULT_GROUP) }) : null;
  const { region, imageId, gatePassedImageId, maxMachines } = config.archil;
  const toolsAllowed = people?.toolsAllowed ?? allowList(config.toolsPeople);
  // With the relay on, tools are reached only through it, by everyone and at once: no key and no tool's address goes to a sandbox. Its address
  // must be archie's own https one (or this computer, for the tests: a real sandbox's mount-tools takes only https); without that, bots have no
  // tools at all rather than their keys.
  // ARCHIE_RELAY=clean comes between off and on: the relay without an address, so nobody has tools and no key can go into a sandbox,
  // while the worker takes the old ones out of every sandbox (apps/worker/src/clean-tools.js).
  const relayOn = env.ARCHIE_RELAY === 'on';
  const relayAt = relayOf(env, config.web.origin);
  const relayUrl = relayAt?.url ?? null;
  if (relayOn && !relayUrl) log('ARCHIE_RELAY is on without an https address for the web app: connected tools are off');
  const connections = createConnections({ db, vault, everyday: everydayOf(env), relay: relayAt, open: (user, tx = db) => isInvited(tx, user, toolsAllowed), reserved: config.web.origin ? [new URL(config.web.origin).hostname] : [], apply: (user) => {
    if (!provisioner) throw new Error('machines are off');
    return provisioner.applyTools(user);
  } });
  const provisioner = env.ARCHIL_API_KEY && region && imageId
    ? createProvisioner({ api: await createArchilApi({ region }), store: createPgStore(db), locks: createPgLocks(db), room: createPgRoom(db, { max: maxMachines }), imageId, approvedImageId: gatePassedImageId, claudeKey: claudeKeyFrom({ db, vault }), tools: connections, onUse: keepUse(db), log }) : null;
  // Discord tokens have their own key and file. Only the web process writes there; the gateway and worker are given less.
  const discordVault = env.ARCHIE_DISCORD_KEY && env.ARCHIE_DISCORD_FILE ? openVault({ file: env.ARCHIE_DISCORD_FILE, key: env.ARCHIE_DISCORD_KEY, group: groupOf(env.ARCHIE_DISCORD_GROUP) }) : null;
  const discordApps = createDiscordApps({ db, vault: discordVault, attach: ownAppsOn(env), inspect: inspectToken, reserved: { appIds: config.discord.appId ? [String(config.discord.appId)] : [] }, log });
  // Slack ones are in the same vault, under names of their own.
  const slackApps = createSlackApps({ db, vault: discordVault, attach: ownAppsOn(env), inspect: inspectTokens, reserved: { appIds: config.slack.appId ? [config.slack.appId] : [] }, sweep: discordApps.sweep, log });
  // The tool relay: a run reaches a tool only through it. The worker makes the grants, one per run and tool, as it starts the run. Off until the cut-over (ARCHIE_RELAY=on).
  // A grant is only good for someone still on both lists: the people archie serves, and the people who may connect tools.
  const generalAllowed = people?.allowed ?? allowList(config.allowed);
  const eligible = async (user) => await isInvited(db, user, generalAllowed) && await isInvited(db, user, toolsAllowed);
  const lists = people ? IN_DATABASE : [config.allowed ?? [], config.toolsPeople ?? []]; // the same two lists, for the checks that are made inside one SQL statement
  const where = createWhere(db); // for the page's Settings; the look-up "Near me" reads the place itself (grants.near)
  const grants = createGrants({ db, eligible, lists });
  // Nothing is waiting after a restart: what was pending or approved but unused ends, and presses on those cards fail closed.
  const approvals = createApprovals({ db, eligible, lists }); // the last gate before a call is sent asks again
  const relay = vault && relayOn ? createRelay({ grants, key: (row, options) => connections.key(row, options), approve: approveHook({ approvals, log }), names: provisioner?.closesNotes === true, platform: ownAppsOn(env) && discordVault && createPlatform({ app: platformApps({ db, vault: discordVault }) }), everyday: createEveryday({ contact: env.ARCHIE_CONTACT || null, page: config.web?.origin ?? null, openPage: createPageFetcher({ reading: true, notHosts: config.web.origin ? [new URL(config.web.origin).hostname] : [] }) }), log }) : null;
  const ownChannels = createOwnChannels({ db, vault: ownAppsOn(env) ? discordVault : null, allowed: generalAllowed, log });
  const passes = provisioner?.closesNotes === true && provisioner.closesWeb === true && !!relay && !!relayUrl; // as the worker asks before it passes a message on to another bot
  const ownRules = createOwnRules({ db, passes });
  // The looks for new mail, reviews and meetings that wake a bot (ARCHIE_EVENTS): made by the worker, with the same key and for the same people as the relay.
  const events = relay && relayUrl && config.events ? createLook({ db, eligible, key: (row, options) => connections.key(row, options) }) : null;
  // Only the process that serves the relay ends what was waiting on it: the worker starting again must not end approvals the web process is still holding.
  if (relay && serves) await approvals.endAll();
  return { vault, discordVault, provisioner, connections, discordApps, slackApps, ownChannels, ownRules, grants, relay, events, where, onboarding: createOnboarding({ db, provisioner, vault, log, relay: !!relay && !!relayUrl, passes }) };
}
