// Splits test files over CI's machines so that each has about the same work, whatever the files are called.
// The seconds are what a file took on CI (Dec 23 2026). They decide only where a file is played, never whether: one that
// isn't here counts as USUAL and joins by itself, and one that is gone does no harm. Worth updating when one machine's part takes much longer than the others'.
const USUAL = 1;
export const SECONDS = {
  // npm test
  'packages/provision/test/archil-guard-rehearsal.test.js': 109,
  'packages/provision/test/archil-guard-run3.test.js': 72,
  'packages/provision/test/archil-guard.test.js': 54,
  'packages/connectors/test/relay.test.js': 50,
  'packages/connectors/test/connections.test.js': 49,
  'test/runtime-logins/account-deletion.test.js': 24,
  'apps/worker/test/worker.test.js': 23,
  'packages/account-controls/test/account-controls.test.js': 22,
  'packages/slack/test/managed-manager.test.js': 18,
  'test/runtime-logins/runtime-layout.test.js': 15,
  'packages/db/test/slack-managed.test.js': 12,
  'packages/provision/test/lock-sdk.test.js': 12,
  'apps/web/test/discord-apps.test.js': 12,
  'packages/provision/test/room.test.js': 11,
  'packages/provision/test/locks.test.js': 11,
  'packages/provision/test/connections.test.js': 11,
  'deploy/test/runtime-logins.test.js': 10,
  'deploy/test/switch-logins.test.js': 10,
  'deploy/test/start.test.js': 10,
  'packages/triggers/test/due.test.js': 10,
  'apps/gateway/test/router.test.js': 7,
  'packages/discord/test/live.test.js': 6,
  'test/runtime-logins/runtime-roles.test.js': 6,
  'packages/db/test/people.test.js': 6,
  'packages/provision/test/run3-steps.test.js': 6,
  'apps/web/test/web.test.js': 6,
  'packages/db/test/client.test.js': 6,
  // npm run test:e2e
  'test/e2e/story.test.js': 197,
  'test/e2e/discord-app.test.js': 105,
  'test/e2e/slack-app.test.js': 75,
  'test/e2e/delete-account.test.js': 66,
  'test/e2e/people.test.js': 73,
  'test/e2e/persona.test.js': 49,
  'test/e2e/own-apps-off.test.js': 41,
  'test/e2e/relay.test.js': 36,
  'test/e2e/reactions.test.js': 19,
  'test/e2e/sign-in-link.test.js': 7,
  'test/e2e/guards.test.js': 5,
};

/** @param {string} [value]  "2/5": the second of five parts; nothing: all of it  @returns {[number, number]} */
export function parseShard(value, name = 'the shard') {
  if (!value) return [1, 1];
  const [, i, n] = /^([1-9]\d*)\/([1-9]\d*)$/.exec(value)?.map(Number) ?? [];
  if (!i || i > n) throw new Error(`${name} must look like 1/3`);
  return [i, n];
}

/**
 * The files of one part, in the order given. The longest file goes first, each to the part with the least work so far.
 * Every machine works out the same split, so together the parts are every file, each once.
 * @param {string[]} files  paths from the top of the repository
 * @param {[number, number]} shard
 */
export function filesFor(files, [i, n], seconds = SECONDS) {
  const cost = (f) => seconds[f] ?? USUAL;
  const parts = Array.from({ length: n }, () => ({ total: 0, files: new Set() }));
  for (const f of [...new Set(files)].sort((a, b) => cost(b) - cost(a) || (a < b ? -1 : 1))) {
    const least = parts.reduce((x, y) => (y.total < x.total ? y : x));
    least.files.add(f);
    least.total += cost(f);
  }
  return files.filter((f, at) => parts[i - 1].files.has(f) && files.indexOf(f) === at);
}
