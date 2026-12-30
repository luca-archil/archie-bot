import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const NODE = 'public.ecr.aws/docker/library/node:22-trixie-slim';
const DIGEST = `sha256:${'a1'.repeat(32)}`;
const HUB = `docker.io/library/node@${DIGEST}`;

/** The script with a docker and a curl that only write down what they were asked. refuses: { image: how often }; digest: what Amazon's registry names; answers: how curl ends then. */
function pull(t, images, { refuses = {}, digest = DIGEST, answers = 0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pull-images-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const put = (name, text) => { writeFileSync(join(dir, name), text); chmodSync(join(dir, name), 0o755); };
  writeFileSync(join(dir, 'log'), '');
  put('docker', `#!/usr/bin/env bash
echo "$*" >> "${dir}/log"
[ "$1" = pull ] || exit 0
case "$3" in ${Object.entries(refuses).map(([image, n]) => `"${image}") [ "$(grep -cxF "pull -q ${image}" "${dir}/log")" -gt ${n} ];;`).join(' ')} *) true;; esac
`);
  put('curl', `#!/usr/bin/env bash
case "$*" in *"/token/"*) echo '{"token":"t"}';; *) printf 'HTTP/2 200\\r\\nDocker-Content-Digest: ${digest}\\r\\n'; exit ${answers};; esac
`);
  const r = spawnSync('bash', [join(root, 'scripts/pull-images.sh'), ...images], { encoding: 'utf8', env: { PATH: `${dir}:${process.env.PATH}`, PULL_WAIT_SECONDS: '0' } });
  return { status: r.status, said: r.stdout + r.stderr, asked: readFileSync(join(dir, 'log'), 'utf8').trim().split('\n').filter(Boolean) };
}
const from = (image, n = 1) => Array(n).fill(`pull -q ${image}`);

test('an image comes from Amazon\'s registry, also when that refuses at first', (t) => {
  assert.deepEqual(pull(t, [NODE]), { status: 0, said: '', asked: from(NODE) });
  assert.deepEqual(pull(t, [NODE], { refuses: { [NODE]: 2 } }).asked, from(NODE, 3));
});

test('refused three times, the same image comes from Docker Hub by its fingerprint, under the name the check uses', (t) => {
  const r = pull(t, [NODE], { refuses: { [NODE]: 9, [HUB]: 1 } });
  assert.equal(r.status, 0, r.said);
  assert.deepEqual(r.asked, [...from(NODE, 3), ...from(HUB, 2), `tag ${HUB} ${NODE}`]);
  assert.match(r.said, new RegExp(DIGEST));
});

test('nothing else stands in: no fingerprint, or no such image there, and the check fails', (t) => {
  for (const digest of ['', 'latest', 'sha256:abc']) {
    const r = pull(t, [NODE], { refuses: { [NODE]: 9 }, digest });
    assert.equal(r.status, 1);
    assert.deepEqual(r.asked, from(NODE, 3), 'Docker Hub isn\'t asked');
  }
  assert.deepEqual(pull(t, [NODE], { refuses: { [NODE]: 9 }, answers: 22 }).asked, from(NODE, 3), 'nor for a fingerprint that came with a refusal');
  const gone = pull(t, [NODE], { refuses: { [NODE]: 9, [HUB]: 9 } });
  assert.equal(gone.status, 1);
  assert.deepEqual(gone.asked, [...from(NODE, 3), ...from(HUB, 3)]);
  assert.deepEqual([pull(t, ['docker.io/library/node:22']).status, pull(t, ['']).status], [1, 1]);
});

test('the image check downloads every public image it uses, and what the Dockerfile starts from', () => {
  const flow = readFileSync(join(root, '.github/workflows/archil-image.yml'), 'utf8');
  const step = /pull-images\.sh "\$base" public\.ecr\.aws\/docker\/library\/postgres:\{([\d,]+)\}/.exec(flow);
  const majors = step[1].split(',');
  const used = [...flow.replace(step[0], '').matchAll(/public\.ecr\.aws\/docker\/library\/([a-z]+):(\d+|\$major)/g)].map((m) => `${m[1]}:${m[2]}`);
  assert.ok(used.length);
  for (const u of used) assert.ok(u === 'postgres:$major' || majors.some((m) => u === `postgres:${m}`), u);
  for (const m of /for major in ([\d ]+);/.exec(flow)[1].split(' ')) assert.ok(majors.includes(m), m);
  assert.deepEqual(readFileSync(join(root, 'Dockerfile'), 'utf8').match(/^FROM .*$/gm), [`FROM ${NODE}`]);
});
