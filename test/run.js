// npm test: every test file, one after another. TEST_SHARD=<i>/<n> plays only one machine's part (see shards.js).
import { spawn } from 'node:child_process';
import { globSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { filesFor, parseShard } from './shards.js';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const PLACES = ['test', 'packages/*/test', 'apps/*/test', 'deploy/test', 'runtime/test', 'runtime-cc/test',
  'test/surface-contract', 'test/slack-managed', 'test/form-reduction', 'test/runtime-logins'];

const stop = (why) => { console.error(`npm test: ${why}`); process.exit(1); };
const all = PLACES.flatMap((place) => {
  const found = globSync(`${place}/*.test.js`, { cwd: REPO });
  if (!found.length) stop(`no test files in ${place}`);
  return found;
}).sort();
let files;
try { files = filesFor(all, parseShard(process.env.TEST_SHARD, 'TEST_SHARD')); } catch (err) { stop(err.message); }
// Without a file, node --test would look for tests by itself and play something else.
if (!files.length) stop('no test files for this part');
console.log(`${files.length} of ${all.length} test files`);
const child = spawn(process.execPath, ['--test', '--test-concurrency=1', ...process.argv.slice(2), ...files], { cwd: REPO, stdio: 'inherit' });
child.on('error', (err) => stop(err.message));
child.on('close', (code) => { process.exitCode = code ?? 1; });
