// Splits test files over CI's machines so that each has about the same work, whatever the files are called.
// The seconds are what a file took on CI (npm test Jan 2 2027, e2e Dec 23 2026). They decide only where a file is played, never whether: one that
// isn't here counts as USUAL and joins by itself, and one that is gone does no harm. Worth updating when one machine's part takes much longer than the others'.
const USUAL = 1;
export const SECONDS = {
  // npm test
  'packages/connectors/test/connections.test.js': 275,
  'packages/provision/test/archil-guard-rehearsal.test.js': 154,
  'packages/provision/test/connections.test.js': 140,
  'packages/connectors/test/relay.test.js': 123,
  'packages/account-controls/test/account-controls.test.js': 104,
  'apps/worker/test/worker.test.js': 92,
  'packages/triggers/test/due.test.js': 89,
  'apps/worker/test/asked-wakes.test.js': 82,
  'apps/web/test/channels.test.js': 80,
  'packages/provision/test/archil-guard-run3.test.js': 72,
  'packages/provision/test/archil-guard.test.js': 57,
  'test/runtime-logins/runtime-layout.test.js': 57,
  'packages/slack/test/managed-manager.test.js': 51,
  'packages/db/test/people.test.js': 47,
  'packages/db/test/slack-managed.test.js': 47,
  'test/runtime-logins/account-deletion.test.js': 43,
  'apps/web/test/web.test.js': 35,
  'apps/worker/test/background.test.js': 34,
  'apps/web/test/discord-apps.test.js': 33,
  'deploy/test/switch-logins.test.js': 32,
  'packages/provision/test/room.test.js': 32,
  'packages/db/test/guest-days.test.js': 29,
  'packages/connectors/test/look.test.js': 25,
  'deploy/test/runtime-logins.test.js': 24,
  'packages/provision/test/shared-folders-run.test.js': 24,
  'deploy/test/start.test.js': 22,
  'packages/db/test/migrate.test.js': 21,
  'packages/triggers/test/events.test.js': 21,
  'apps/gateway/test/live-session.test.js': 17,
  'test/runtime-logins/runtime-roles.test.js': 17,
  'packages/db/test/persona-migration.test.js': 16,
  'packages/db/test/rule-pass.test.js': 15,
  'packages/triggers/test/hooks.test.js': 15,
  'apps/worker/test/hand-offs.test.js': 13,
  'packages/memory/test/memory.test.js': 13,
  'packages/provision/test/lock-sdk.test.js': 13,
  'apps/web/test/connections.test.js': 12,
  'deploy/test/archil-release.test.js': 12,
  'packages/provision/test/locks.test.js': 12,
  'apps/web/test/slack-apps.test.js': 11,
  'apps/worker/test/asked-reminders.test.js': 10,
  'apps/worker/test/check-ins.test.js': 10,
  'apps/worker/test/push.test.js': 10,
  'apps/worker/test/talk.test.js': 10,
  'packages/provision/test/guest.test.js': 10,
  'packages/db/test/bot-tools.test.js': 9,
  'packages/db/test/slack-apps.test.js': 9,
  'test/runtime-logins/runtime-cutover.test.js': 9,
  'apps/gateway/test/router.test.js': 8,
  'packages/db/test/discord-app-migration.test.js': 8,
  'packages/db/test/rule-skips.test.js': 8,
  'packages/provision/test/store-image-adapter.test.js': 8,
  'runtime-cc/test/outcomes.test.js': 8,
  'test/slack-managed/manager.test.js': 8,
  'apps/gateway/test/own-apps.test.js': 7,
  'apps/gateway/test/people.test.js': 7,
  'apps/worker/test/channels-from-page.test.js': 7,
  'packages/db/test/reminder-press.test.js': 7,
  'packages/db/test/rule-about.test.js': 7,
  'packages/discord/test/live.test.js': 7,
  'packages/provision/test/undo-files.test.js': 7,
  'runtime-cc/test/binary.test.js': 7,
  'apps/gateway/test/own-slack-apps.test.js': 6,
  'apps/gateway/test/tools-form.test.js': 6,
  'apps/worker/test/guests.test.js': 6,
  'apps/worker/test/joins.test.js': 6,
  'packages/db/test/client.test.js': 6,
  'packages/db/test/hand-offs.test.js': 6,
  'packages/db/test/rules.test.js': 6,
  'packages/provision/test/run3-steps.test.js': 6,
  'apps/web/test/own-rules.test.js': 5,
  'apps/worker/test/digest.test.js': 5,
  'deploy/test/people-start.test.js': 5,
  'packages/db/test/quiet-channels.test.js': 5,
  'packages/db/test/rule-remind.test.js': 5,
  'packages/db/test/works-alone.test.js': 5,
  'packages/provision/test/provision.test.js': 5,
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
