// The parts of the MVP that aren't in this code yet. A scenario that needs one is reported as WAITING, never as
// passed, and runs by itself once the piece is here. It was written against the plan's contracts, not real code, so
// expect to correct names in it (those are in `wording` below) when its piece lands.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const at = (p) => fileURLToPath(new URL(`../../${p}`, import.meta.url));
const has = (...files) => files.every((f) => existsSync(at(f)));
const migration = (n) => readdirSync(at('packages/db/migrations')).some((f) => f.startsWith(n));
const uses = (folder, what) => has(folder) && readdirSync(at(folder), { recursive: true }).some((f) => f.endsWith('.js') && what.test(readFileSync(`${at(folder)}/${f}`, 'utf8')));

/** landed: what the piece does is here, not only its table or an empty package (groundwork brings those early). */
export const PIECES = {
  G: { name: 'groundwork (allowed people, buttons, home channel)', landed: () => migration('0005') && uses('apps/gateway/src', /\ballowed\b|allowList/) && uses('apps/web/src', /\ballowed\b|allowList/) },
  D: { name: 'Discord', landed: () => uses('apps/gateway/src', /@archie\/discord/) && uses('packages/discord/src', /^export (?!\{\s*\})/m) },
  A: { name: 'one archie for a Slack and a Discord account', landed: () => uses('apps/web/src', /\/api\/adding/) },
  W: { name: 'schedules, tasks and watches', landed: () => migration('0006') && has('apps/worker/src/steps/due.js') },
  M: { name: 'memory about the person', landed: () => migration('0007') && has('apps/worker/src/steps/outbox.js') },
  C: { name: 'connected tools', landed: () => migration('0008') && has('apps/web/src/api/connections.js') },
  L: { name: 'plan limits and expired logins for background runs', landed: () => migration('0009') && has('apps/worker/src/steps/limits.js') },
  P: { name: 'per-bot personas', landed: () => migration('0015') && uses('apps/web/src/api', /\/api\/bots\/persona/) },
  PI: { name: 'picture avatars for bots', landed: () => uses('apps/web/src/api', /\/api\/bots\/avatar/) },
  DA: { name: 'a bot with its own Discord app', landed: () => migration('0016') && uses('apps/web/src/api', /\/api\/bots\/discord-app/) },
  CH: { name: 'Discord own-app channels', landed: () => uses('apps/web/src', /bot_discord_channels/) && uses('apps/gateway/src', /bot_discord_channels/) },
  R2: { name: 'tool relay step 2: approve before write', landed: () => migration('0018') && has('packages/connectors/src/relay/approvals.js', 'apps/gateway/src/presses/tool.js') },
  R3: { name: 'tool relay step 3: runs get grants', landed: () => uses('packages/provision/src', /\.mint\(/) || uses('apps/worker/src', /\.mint\(/) },
  L2: { name: 'deleting an account', landed: () => has('apps/web/src/api/account.js', 'apps/worker/src/steps/delete-account.js') },
};

/** What a person types, or the page sends, for pieces that don't exist yet or came after the scenarios. */
export const wording = {
  schedule: (bot, when, job) => `schedule add ${bot} ${when} | ${job}`,
  task: (bot, when, job) => `task add ${bot} ${when.toISOString()} | ${job}`,
  watch: (bot, url, job) => `watch add ${bot} ${url} | ${job}`,
  forget: (fact) => `forget ${fact}`,
  connect: ['/api/connections', { name: 'notebook', url: 'https://tools.example.com/mcp', key: 'e2e-tool-key-123456' }],
  disconnect: ['/api/connections/remove', { name: 'notebook' }],
  enable: (bot) => ['/api/connections/enable', { name: 'notebook', bot }],
  // Discord own-app channels (notes/plan/channels-plan.md): the owner approves a channel for one bot.
  channels: { at: '/api/bots/discord-app/channels', env: { ARCHIE_DISCORD_CHANNELS: 'on' } }, // preview ({bot, channel}) then confirm ({confirm}); DELETE ({bot, channel}) revokes
  // The tool relay, steps 2 and 3 (notes/plan/tool-relay-design.md; button names from apps/gateway/src/presses/tool.js and the card).
  relay: { at: '/relay/v1', allow: 'Allow once', decline: 'Decline', env: { ARCHIE_RELAY: 'on' } },
  deleteAccount: ['/api/account/delete', (chats) => ({ confirm: 'delete my account', chats })],
  deleting: /Your account is being deleted/,
  gone: /Your archie account is gone\./,
  slow: /longer/i, // to the person, once, after 10 tries
  slowLog: /delet\w*[^\n]*(tries|attempts|longer)/i, // to the operator
  // Per-bot personas (notes/feat-persona/tests-plan.md), as Builder's PR 103 has them. Pictures (piece PI) are my proposal.
  persona: {
    edit: '/api/bots/persona', // POST { bot, displayName?, personality?, greeting?, instructions? }; refusals: { error: code }
    avatar: '/api/bots/avatar', // POST { bot, image: base64 of a PNG or JPEG }
    chat: (bot, field, text) => `edit ${bot} ${field} "${text}"`, // /archie edit <bot> <name|personality|greeting|instructions> "<text>"; no avatar in chat
    fields: ['displayName', 'personality', 'greeting', 'instructions'],
    limits: { name: 40, personality: 4000, greeting: 500, instructions: 4000 },
    avatarPath: /\/avatar\/[A-Za-z0-9_-]{16,}\.png$/,
    refused: (r) => r.status >= 400 && r.status < 500,
  },
  mismatchLog: /delet\w*[^\n]*(match|name|label)/i,
};

export const WAITING = 'WAITING for ';
export const missing = (needs) => needs.filter((p) => !PIECES[p].landed());
let broken = null;
let world = () => null;
/** The app the scenarios of this file play in. @param {() => any} get */
export const playIn = (get) => { world = get; };

/**
 * One scenario of the story. They run in order, in one app. A request the stand-ins didn't know, or a command they had
 * to stop, fails the scenario it happened in.
 * @param {string} name
 * @param {{ needs?: (keyof typeof PIECES)[], base?: boolean, timeout?: number }} o  base: the later ones can't work without it
 * @param {() => Promise<void>} play
 */
export function scenario(name, { needs = [], base = false, timeout = 180_000 }, play) {
  const waiting = missing(needs);
  const skip = waiting.length ? `${WAITING}${waiting.map((p) => `${p}: ${PIECES[p].name}`).join(' and ')}` : false;
  test(name, { skip, timeout: timeout + 30_000 }, async () => {
    if (broken) throw Object.assign(new Error(`not played: "${broken}" failed`), { stack: `not played: "${broken}" failed` });
    const w = world();
    const problems = () => [...w?.archil.problems ?? [], ...w?.providers.problems ?? []];
    const before = new Set(problems());
    const fresh = () => problems().filter((p) => !before.has(p));
    let timer;
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => {
        broken = name; // it may still be doing things, so nothing after it would mean much
        reject(new Error(`not done after ${timeout / 1000} s`));
      }, timeout);
    });
    try {
      await Promise.race([play(), late]);
      if (fresh().length) throw new Error('the stand-ins had problems');
    } catch (err) {
      if (base) broken ??= name;
      w?.archil.stopAll();
      if (fresh().length) err.message += `\nThe stand-ins said:\n  ${fresh().join('\n  ')}`;
      throw err;
    } finally { clearTimeout(timer); }
  });
}
