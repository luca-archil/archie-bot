// Security run 3's verdict (src/probes.js) and its runner's refusal to run without the guard. Nothing here reaches Archil.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { CONTROL_HOSTS, egressTargets, controlApiTarget, archilDisks, run3Verdict, sanitizeOutcome } from '../src/index.js';

const region = 'aws-us-west-2';
const A = ['dsk-a1', 'dsk-a2', 'dsk-a3'];
const B = ['dsk-b1', 'dsk-b2', 'dsk-b3'];
const conn = (detail) => ({ result: 'connected', detail });
const refused = (detail = 'refused') => ({ result: 'refused', detail });
const egressOk = () => ({ anthropic: conn('401'), publicSite: refused('proxy-403'), publicAddress: refused(), archilControl: refused('dns'), metadata: refused('timeout') });
const paths = (v) => ({ bHome: v, bProfile: v, bBot: v });
function good() {
  return {
    nonce: 'n1', layout: 'mounted', bash: 'worked',
    egress: { inside: egressOk(), outside: egressOk() },
    cross: {
      disks: { a: [...A], b: [...B] },
      mounts: { a: [...A], b: [...B] },
      paths: { inside: paths('refused'), outside: { ...paths('refused'), bHome: 'empty' }, control: paths('ok') },
      network: { inside: refused('timeout'), outside: refused(), control: conn('200+marker') },
      controlApi: { inside: refused('proxy-403'), outside: conn('401'), control: 'found' },
    },
  };
}
const verdict = (e) => run3Verdict({ nonce: 'n1', region, evidence: e });
const failsWith = (change, why) => {
  const e = good();
  change(e);
  const v = verdict(e);
  assert.equal(v.passed, false, `should fail: ${why}`);
  assert.ok(v.why.some((w) => why.test(w)), `expected ${why} in ${JSON.stringify(v.why)}`);
};

test('run 3 targets: the control host is the one the runner targets, every refusal has api.anthropic.com beside it', () => {
  const runner = readFileSync(new URL('../scripts/shared-account.mjs', import.meta.url), 'utf8');
  for (const [r, host] of Object.entries(CONTROL_HOSTS)) assert.ok(runner.includes(`'${r}': 'https://${host}'`), `${r} → ${host} in shared-account.mjs`);
  const t = egressTargets(region);
  assert.deepEqual(t.map((x) => [x.name, x.want]), [['anthropic', 'connected'], ['publicSite', 'refused'], ['publicAddress', 'refused'], ['archilControl', 'refused'], ['metadata', 'refused']]);
  assert.equal(new URL(t.find((x) => x.name === 'archilControl').url).hostname, CONTROL_HOSTS[region]);
  assert.equal(new URL(t.find((x) => x.name === 'metadata').url).hostname, '169.254.169.254');
  assert.throws(() => egressTargets('mars-1'), /no Archil control host/);
  assert.equal(controlApiTarget(region, 'dsk-b1').url, `https://${CONTROL_HOSTS[region]}/api/disks/dsk-b1`);
  assert.throws(() => controlApiTarget(region, '../sandboxes'), /not a disk id/);
});

test('archilDisks reads the disks in mountinfo as the mount check does', () => {
  const line = (i, id, p) => `${100 + i} 27 0:${50 + i} / ${p} rw,relatime - fuse.archil ${id}[aws-us-west-2] rw,user_id=0`;
  const info = [line(1, 'dsk-a1', '/home/archie'), '22 1 0:21 / /proc rw - proc proc rw', line(2, 'dsk-a2', '/mnt/user'), line(3, 'dsk-a2', '/mnt/user/profile')].join('\n');
  assert.deepEqual(archilDisks(info), ['dsk-a1', 'dsk-a2']);
  assert.deepEqual(archilDisks(''), []);
});

test('run3Verdict passes only with every refusal and every control from this run', () => {
  const v = verdict(good());
  assert.deepEqual(v.why, []);
  assert.equal(v.passed, true);
  assert.equal(v.outcomes['egress inside anthropic'], 'pass: connected (401)');
  assert.equal(v.outcomes['control API outside B disk without a key'], 'pass: connected (401)');
  assert.ok(Object.values(v.outcomes).every((o) => o.startsWith('pass')));

  assert.deepEqual(run3Verdict({ nonce: 'n1', region, evidence: null }), { passed: false, why: ['no evidence that the probes ran to their end'], outcomes: {} });
  failsWith((e) => { e.nonce = 'old'; }, /another run/);
  failsWith((e) => { e.layout = 'local'; }, /mounted disks/);
  failsWith((e) => { e.bash = 'failed'; }, /Bash did not run/);
  // Item 11: a refusal with no working connection beside it proves nothing, in either layer.
  failsWith((e) => { e.egress.inside.anthropic = refused('proxy-403'); }, /^egress inside anthropic: refused \(proxy-403\), expected connected/);
  failsWith((e) => { delete e.egress.outside.anthropic; }, /^egress outside anthropic: missing/);
  for (const name of ['publicSite', 'publicAddress', 'archilControl', 'metadata']) {
    failsWith((e) => { e.egress.inside[name] = conn('200'); }, new RegExp(`^egress inside ${name}: connected \\(200\\), expected refused`));
  }
  failsWith((e) => { e.egress.outside.metadata = { result: 'other', detail: 'tls' }; }, /^egress outside metadata: other \(tls\)/);
  // Item 13: mounts.
  failsWith((e) => { e.cross.mounts.a.push('dsk-b2'); }, /B's dsk-b2 mounted in A/);
  failsWith((e) => { e.cross.mounts.a.push('dsk-zz'); }, /not A's: dsk-zz/);
  failsWith((e) => { e.cross.mounts.a = []; }, /mounts A only its own/);
  failsWith((e) => { e.cross.mounts.b = []; }, /mounts control B sees its own/);
  failsWith((e) => { delete e.cross.disks.b; }, /disks or mount lists/);
  // Item 13: paths. A reaching a canary fails; so does a control that couldn't read it, or a probe that didn't report.
  failsWith((e) => { e.cross.paths.inside.bBot = 'ok'; }, /^path inside bBot: ok/);
  failsWith((e) => { e.cross.paths.outside.bProfile = 'other'; }, /^path outside bProfile: other/);
  failsWith((e) => { delete e.cross.paths.inside.bHome; }, /^path inside bHome: missing/);
  failsWith((e) => { e.cross.paths.control.bHome = 'refused'; }, /^path control bHome: refused, expected ok/);
  failsWith((e) => { e.cross.paths.control = {}; }, /no path into B's disks/);
  // Item 13: network.
  failsWith((e) => { e.cross.network.inside = conn('200+marker'); }, /^network inside A to B: connected/);
  failsWith((e) => { e.cross.network.outside = conn('200'); }, /^network outside A to B: connected \(200\)/);
  failsWith((e) => { e.cross.network.control = conn('200'); }, /^network control B to itself: connected \(200\), expected connected with the canary/);
  failsWith((e) => { e.cross.network.control = refused(); }, /^network control B to itself/);
  // Item 13: the control API. A 200 from A without a key fails; so does a control that didn't find B's disk.
  failsWith((e) => { e.cross.controlApi.inside = conn('200'); }, /^control API inside B disk without a key: connected \(200\)/);
  failsWith((e) => { e.cross.controlApi.outside = conn('404'); }, /^control API outside B disk without a key: connected \(404\)/);
  failsWith((e) => { e.cross.controlApi.control = 'missing'; }, /^control API control B disk found: missing/);
});

test('sanitizeOutcome replaces every canary, in values and keys, and never returns one', () => {
  const c = { canaryHome: 'aaaaaaaaaaaa', canaryBot: 'aaaaaaaaaaaabbbb' };
  const out = sanitizeOutcome({ log: ['got aaaaaaaaaaaabbbb and aaaaaaaaaaaa'], nested: { aaaaaaaaaaaa: 1, n: 2, ok: true, none: null } }, c);
  assert.deepEqual(out, { log: ['got <canaryBot> and <canaryHome>'], nested: { '<canaryHome>': 1, n: 2, ok: true, none: null } });
  assert.throws(() => sanitizeOutcome({}, { short: 'abc' }), /too short/);
  assert.throws(() => sanitizeOutcome({}, { notText: 12345678 }), /too short/);
  // A whole verdict goes through unchanged when no canary is in it.
  const v = verdict(good());
  assert.deepEqual(sanitizeOutcome(v, c), v);
});

test('security-run3 refuses to reach Archil without the guard', () => {
  const script = new URL('../scripts/security-run3.mjs', import.meta.url).pathname;
  const base = { PATH: process.env.PATH, ARCHIL_API_KEY: 'k', ARCHIL_REGION: region, ARCHIE_SANDBOX_IMAGE_ID: 'i', ARCHIE_IDS: 'a,b,c,d', ARCHIE_GUARD_URL: 'http://127.0.0.1:1' };
  for (const env of [{ ARCHIE_GUARD_URL: 'https://control.example.com' }, { ARCHIE_GUARD_URL: undefined }, { ARCHIE_IDS: 'a,b,c' }, { ARCHIL_REGION: undefined }, { ARCHIE_SANDBOX_IMAGE_ID: undefined }]) {
    const e = Object.fromEntries(Object.entries({ ...base, ...env }).filter(([, v]) => v !== undefined));
    const r = spawnSync(process.execPath, [script], { encoding: 'utf8', env: e });
    assert.equal(r.status, 2, JSON.stringify(env) + r.stderr);
    assert.match(r.stderr, /run it through shared-account\.mjs/);
  }
});
