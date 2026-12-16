// npm run test:e2e [-- --strict]: plays the story and says plainly what was not tested.
// Ends with an error if a scenario failed or, with --strict, if one is still waiting for a piece.
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import { fileURLToPath } from 'node:url';
import { WAITING } from './pieces.js';

const strict = process.argv.includes('--strict');
const count = { passed: 0, failed: 0 };
const waiting = [];
const stream = run({ files: [fileURLToPath(new URL('./story.test.js', import.meta.url))], concurrency: false });
// The file itself is reported as a test too, except when it only ran the ones inside it.
const isFile = (t) => t.name.endsWith('story.test.js');
stream.on('test:pass', (t) => {
  if (isFile(t)) return;
  if (t.skip !== undefined) waiting.push(`${t.name}\n      ${t.skip}`);
  else count.passed += 1;
});
stream.on('test:fail', () => { count.failed += 1; });
stream.compose(new spec()).on('end', () => {
  const odd = waiting.filter((x) => !x.includes(WAITING));
  console.log(`\n${count.passed} passed, ${count.failed} failed, ${waiting.length} WAITING (not tested)`);
  for (const x of waiting) console.log(`  - ${x}`);
  if (count.failed || odd.length || !count.passed || (strict && waiting.length)) process.exitCode = 1;
}).pipe(process.stdout);
