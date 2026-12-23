// Started by run.js, in a place without a network. Plays everything and says plainly what was not tested.
// Ends with an error if a scenario failed or, with --strict, if one is still waiting for a piece.
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import { fileURLToPath } from 'node:url';
import { missing, WAITING } from './pieces.js';
import { requireSealed } from './sealed.js';

requireSealed();
const strict = process.argv.includes('--strict');
// E2E_ONLY=<file name>: play only that file, as while writing it.
// E2E_SHARD=<i>/<n>: play every n-th file, starting at the i-th. CI plays all n at once, on n machines; a new file joins one by itself.
const shard = process.env.E2E_SHARD ? /^([1-9]\d*)\/([1-9]\d*)$/.exec(process.env.E2E_SHARD)?.slice(1).map(Number) : [1, 1];
if (!shard || shard[0] > shard[1]) { console.error('e2e: E2E_SHARD must look like 1/3'); process.exit(1); }
// The longest file is first, with short ones where its machine's turn comes round.
const files = ['story.test.js', 'delete-account.test.js', 'reactions.test.js', 'guards.test.js', 'people.test.js', 'sign-in-link.test.js']
  // Personas are played once the persona code is here: until then, with --strict, their WAITING would fail every run on main.
  .concat(missing(['P']).length ? [] : ['persona.test.js'])
  .concat(missing(['DA']).length ? [] : ['discord-app.test.js', 'own-apps-off.test.js'])
  .concat(missing(['DA', 'CH']).length ? [] : ['discord-channels.test.js'])
  .concat(missing(['R2']).length ? [] : ['relay.test.js'])
  .filter((f, i) => i % shard[1] === shard[0] - 1)
  .filter((f) => !process.env.E2E_ONLY || f === process.env.E2E_ONLY).map((f) => fileURLToPath(new URL(f, import.meta.url)));
const count = { passed: 0, failed: 0 };
const waiting = [];
// forceExit: what a scenario that ran out of time left going must not keep its file, and so the whole run, from ending.
const stream = run({ files, concurrency: false, forceExit: true });
// A file itself is reported as a test too, except when it only ran the ones inside it.
const isFile = (t) => t.name.endsWith('.test.js');
stream.on('test:pass', (t) => {
  if (isFile(t)) return;
  if (t.skip !== undefined) waiting.push(`${t.name}\n      ${t.skip}`);
  else count.passed += 1;
});
stream.on('test:fail', (t) => { if (!isFile(t) || t.details.error?.failureType !== 'subtestsFailed') count.failed += 1; });
stream.compose(new spec()).on('end', () => {
  const odd = waiting.filter((x) => !x.includes(WAITING));
  console.log(`\n${count.passed} passed, ${count.failed} failed, ${waiting.length} WAITING (not tested)`);
  for (const x of waiting) console.log(`  - ${x}`);
  if (count.failed || odd.length || !count.passed || (strict && waiting.length)) process.exitCode = 1;
}).pipe(process.stdout);
