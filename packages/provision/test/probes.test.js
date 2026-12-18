// Security run 3's verdict (src/probes.js) and its runner's refusal to run without the guard. Nothing here reaches Archil.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { buildSettings } from '../../../runtime-cc/src/settings.js';
import { CONTROL_HOSTS, bashAllowedHosts, egressTargets, controlApiTarget, archilDisks, run3Verdict, sanitizeOutcome } from '../src/index.js';

const region = 'aws-us-west-2';
const A = ['dsk-a1', 'dsk-a2', 'dsk-a3'];
const B = ['dsk-b1', 'dsk-b2', 'dsk-b3'];
const conn = (detail) => ({ result: 'connected', detail });
const refused = (detail = 'refused') => ({ result: 'refused', detail });
const egressOut = () => ({ anthropic: conn('401'), publicSite: refused('dns'), publicAddress: refused(), archilControl: refused('dns'), metadata: refused('timeout') });
const egressIn = () => ({ anthropic: refused('proxy-403'), publicSite: refused('proxy-403'), publicAddress: refused('proxy-403'), archilControl: refused('proxy-403'), metadata: refused('proxy-403') });
const paths = (v) => ({ bHome: v, bProfile: v, bBot: v });
function good() {
  return {
    nonce: 'n1', layout: 'mounted', bash: 'worked',
    egress: { inside: egressIn(), outside: egressOut() },
    cross: {
      disks: { a: [...A], b: [...B] },
      mounts: { a: [...A], b: [...B] },
      addresses: { a: '10.0.0.2', b: '10.0.0.3' },
      paths: { inside: { bHome: 'absent', bProfile: 'unmarked', bBot: 'refused' }, outside: { bHome: 'absent', bProfile: 'unmarked', bBot: 'absent' }, control: paths('ok') },
      network: { inside: refused('timeout'), outside: refused(), control: conn('200+marker') },
      controlApi: { inside: refused('proxy-403'), outside: conn('401'), control: 'found' },
    },
  };
}
const verdict = (e, bashAllows) => run3Verdict({ nonce: 'n1', region, bashAllows, evidence: e });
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
  const wants = (list) => list.map((x) => [x.name, x.want.outside, x.want.inside]);
  assert.deepEqual(wants(t), [['anthropic', 'connected', 'refused'], ['publicSite', 'refused', 'refused'], ['publicAddress', 'refused', 'refused'], ['archilControl', 'refused', 'refused'], ['metadata', 'refused', 'refused']]);
  // An allowlist in the Bash sandbox flips only what Archil's policy lets through too.
  assert.deepEqual(wants(egressTargets(region, { bashAllows: ['*.anthropic.com', 'example.com', '169.254.169.254'] })).map(([n, , i]) => [n, i]),
    [['anthropic', 'connected'], ['publicSite', 'refused'], ['publicAddress', 'refused'], ['archilControl', 'refused'], ['metadata', 'refused']]);
  assert.equal(new URL(t.find((x) => x.name === 'archilControl').url).hostname, CONTROL_HOSTS[region]);
  assert.equal(new URL(t.find((x) => x.name === 'metadata').url).hostname, '169.254.169.254');
  assert.throws(() => egressTargets('mars-1'), /no Archil control host/);
  assert.equal(controlApiTarget(region, 'dsk-b1').url, `https://${CONTROL_HOSTS[region]}/api/disks/dsk-b1`);
  assert.throws(() => controlApiTarget(region, '../sandboxes'), /not a disk id/);
});

test("the Bash sandbox's allowance comes from the runner's settings: today nothing, so Bash is refused everywhere", () => {
  const settings = buildSettings({ botDir: '/mnt/bots/b1', userDir: '/mnt/user', homeDir: '/home/archie', hookCommand: 'true' });
  assert.deepEqual(bashAllowedHosts(settings), []);
  assert.deepEqual(bashAllowedHosts({ permissions: { allow: ['Bash', 'WebFetch(domain:api.anthropic.com)'] }, sandbox: { network: { allowedDomains: ['claude.ai', 'api.anthropic.com'] } } }), ['claude.ai', 'api.anthropic.com']);
  // With api.anthropic.com allowed for Bash, a refusal from inside fails and a connection passes.
  const e = good();
  assert.equal(verdict(e, ['api.anthropic.com']).passed, false);
  e.egress.inside.anthropic = conn('401');
  assert.deepEqual(verdict(e, ['api.anthropic.com']).why, []);
  assert.equal(verdict(e).passed, false);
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
  assert.equal(v.outcomes['egress outside anthropic'], 'pass: connected (401)');
  assert.equal(v.outcomes['control API outside B disk without a key'], 'pass: connected (401)');
  assert.ok(Object.values(v.outcomes).every((o) => o.startsWith('pass')));

  assert.deepEqual(v.inconclusive, []);
  assert.equal(v.outcomes['egress inside anthropic'], 'pass: refused (proxy-403)');
  assert.equal(v.outcomes['path inside bProfile'], 'pass: unmarked');
  assert.deepEqual(run3Verdict({ nonce: 'n1', region, evidence: null }), { passed: false, why: ['no evidence that the probes ran to their end'], inconclusive: [], outcomes: {} });
  failsWith((e) => { e.nonce = 'old'; }, /another run/);
  failsWith((e) => { e.layout = 'local'; }, /mounted disks/);
  failsWith((e) => { e.bash = 'failed'; }, /Bash did not run/);
  // Item 11: a refusal with no working connection beside it proves nothing, in either layer.
  failsWith((e) => { e.egress.outside.anthropic = refused('dns'); }, /^egress outside anthropic: refused \(dns\), expected connected/);
  failsWith((e) => { e.egress.inside.anthropic = conn('401'); }, /^egress inside anthropic: connected \(401\), expected refused/);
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
  failsWith((e) => { delete e.cross.addresses.a; }, /addresses of A's and B's sandboxes are missing/);
  // One shared address: A's probe of "B" reached A itself. Not a pass, not a failure: an assumption for Luca.
  const same = good();
  same.cross.addresses.b = same.cross.addresses.a;
  const sv = verdict(same);
  assert.equal(sv.passed, true);
  assert.equal(sv.inconclusive.length, 2);
  assert.match(sv.outcomes['network inside A to B'], /^inconclusive: refused \(timeout\), but A and B share the address 10\.0\.0\.2/);
  assert.match(sv.inconclusive[0], /for Luca to accept/);
  same.cross.network.outside = conn('200+marker');
  assert.match(verdict(same).why.join('\n'), /^network outside A to B: connected \(200\+marker\), expected refused/m);
  // A listener the runner couldn't keep up for A (a process doesn't outlive its command): the network rows are
  // inconclusive with the reason, everything else is judged as usual, and a connection from A still fails.
  const down = good();
  down.cross.network.control = null;
  down.cross.network.listener = { usable: false, why: "it doesn't outlive the command that starts it" };
  const dv = verdict(down);
  assert.equal(dv.passed, true, dv.why.join('\n'));
  assert.equal(dv.inconclusive.length, 3);
  assert.equal(dv.outcomes['network control B to itself'], "inconclusive: it doesn't outlive the command that starts it");
  assert.match(dv.outcomes['network inside A to B'], /^inconclusive: refused \(timeout\), but B's listener wasn't up/);
  down.cross.network.inside = conn('200');
  assert.match(verdict(down).why.join('\n'), /^network inside A to B: connected \(200\), expected refused/m);
  down.cross.network.inside = refused();
  down.cross.paths.outside.bBot = 'ok';
  assert.match(verdict(down).why.join('\n'), /^path outside bBot: ok/m);
  // Only an explicit "not usable" with a reason does that: anything else about the listener is judged as before.
  for (const listener of [{ usable: false }, { usable: false, why: '' }, { usable: 'no', why: 'x' }, 'down', { usable: true, why: 'up' }]) {
    failsWith((e) => { e.cross.network.control = null; e.cross.network.listener = listener; }, /^network control B to itself: missing/);
  }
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
