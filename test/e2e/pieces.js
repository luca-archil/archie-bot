// The parts of the MVP that aren't in this code yet. A scenario that needs one is reported as WAITING, never as
// passed, and runs by itself once the piece is here. It was written against the plan's contracts, not real code, so
// expect to correct names in it (those are in `wording` below) when its piece lands.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const at = (p) => fileURLToPath(new URL(`../../${p}`, import.meta.url));
const migration = (n) => readdirSync(at('packages/db/migrations')).some((f) => f.startsWith(n));
const sources = ['apps/gateway/src', 'apps/web/src', 'apps/worker/src'];

export const PIECES = {
  G: { name: 'groundwork (allowed people, buttons, home channel)', landed: () => migration('0005') },
  D: { name: 'Discord', landed: () => existsSync(at('packages/discord/src')) && /@archie\/discord/.test(readFileSync(at('apps/gateway/src/main.js'), 'utf8')) },
  W: { name: 'schedules, tasks and watches', landed: () => migration('0006') },
  M: { name: 'memory about the person', landed: () => migration('0007') },
  C: { name: 'connected tools', landed: () => migration('0008') },
  L: { name: 'plan limits and expired logins for background runs', landed: () => migration('0009') },
  X: { name: 'deleting an account (in no piece of the plan)', landed: () => sources.some((d) => readdirSync(at(d), { recursive: true }).some((f) => f.endsWith('.js') && readFileSync(`${at(d)}/${f}`, 'utf8').includes('deleteUser('))) },
};

/** What a person types, or the page sends, for pieces that don't exist yet. */
export const wording = {
  schedule: (bot, when, job) => `schedule ${bot} "${when}" "${job}"`,
  task: (bot, when, job) => `task ${bot} "${when}" "${job}"`,
  watch: (bot, url, job) => `watch ${bot} ${url} "${job}"`,
  forget: (fact) => `forget ${fact}`,
  connect: ['/api/connections', { name: 'notebook', url: 'https://tools.e2e.test/mcp', key: 'e2e-tool-key-123456' }],
  enable: (bot) => ['/api/connections/enable', { name: 'notebook', bot }],
  deleteAccount: ['/api/account/delete', { confirm: true }],
};

export const WAITING = 'WAITING for ';
let broken = null;

/**
 * One scenario of the story. They run in order, in one app.
 * @param {string} name
 * @param {{ needs?: (keyof typeof PIECES)[], base?: boolean }} o  base: the later ones can't work without it
 * @param {() => Promise<void>} play
 */
export function scenario(name, { needs = [], base = false }, play) {
  const waiting = needs.filter((p) => !PIECES[p].landed());
  const skip = waiting.length ? `${WAITING}${waiting.map((p) => `${p}: ${PIECES[p].name}`).join(' and ')}` : false;
  test(name, { skip, timeout: 180_000 }, async () => {
    if (broken) throw Object.assign(new Error(`not played: "${broken}" failed`), { stack: `not played: "${broken}" failed` });
    try { await play(); } catch (err) { if (base) broken = name; throw err; }
  });
}
