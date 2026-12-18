// Security run 3's verdict (src/probes.js) and its runner's refusal to run without the guard. Nothing here reaches Archil.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { buildSettings } from '../../../runtime-cc/src/settings.js';
import { CONTROL_HOSTS, bashAllowedHosts, egressTargets, controlApiTarget, archilDisks, run3Verdict, sanitizeOutcome } from '../src/index.js';
import { planNames, run3MapFaults, RUN3_C_OUTCOMES } from '../scripts/shared-account.mjs';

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

// B's listener not serving for A (attempt 2: it didn't outlive the command that started it). Judged end to end, as
// shared-account.mjs judges the map, whose rules (MAY_BE_INCONCLUSIVE) this doesn't change.
const RUN3_IDS = [1, 2, 3, 4].map((n) => `0000000${n}-0000-4000-8000-000000000000`);
const DOWN = "the listener answered in its own command but not from a later one; it doesn't outlive the command that starts it";
const listenerDown = () => {
  const e = good();
  e.cross.addresses.b = e.cross.addresses.a; // as on Archil: both 192.168.249.2
  e.cross.network.control = null;
  e.cross.network.listener = { usable: false, why: DOWN, self: conn('200+marker') };
  return e;
};
const mapFaults = (e) => {
  const names = planNames({ runId: 'cd'.repeat(8), region, run3: RUN3_IDS });
  const journal = { entries: names.disks.map((name, i) => ({ op: 'created', kind: 'disk', name, id: [...A, ...B][i] })) };
  const verdict = run3Verdict({ nonce: 'n1', region, bashAllows: [], evidence: e });
  return { verdict, faults: run3MapFaults({ nonce: 'n1', region, passed: verdict.passed, bashAllows: [], verdict, evidence: e }, { journal, names }) };
};

test('listener not serving: both A-to-B rows inconclusive, nothing else, and the map still passes', () => {
  const { verdict, faults } = mapFaults(listenerDown());
  assert.deepEqual(faults, []);
  assert.equal(verdict.passed, true, verdict.why.join('\n'));
  assert.deepEqual(Object.entries(verdict.outcomes).filter(([, o]) => !o.startsWith('pass:')).map(([k]) => k), ['network inside A to B', 'network outside A to B']);
  assert.equal(verdict.inconclusive.length, 2);
  for (const line of verdict.inconclusive) assert.match(line, /listener not serving: A-to-B network not tested/);
  assert.match(verdict.outcomes['network control B to itself'], /^pass: connected \(200\+marker\) in the listener's own command; not serving for A: the listener answered/);
  // The same with distinct addresses: still the listener's reason, not a pass.
  const apart = listenerDown();
  apart.cross.addresses.b = '10.0.0.3';
  assert.match(mapFaults(apart).verdict.outcomes['network inside A to B'], /^inconclusive: .*listener wasn't serving/);
});

test('listener not serving: a refusal from A never counts as a pass, and a connection from A still fails', () => {
  for (const sameAddress of [true, false]) {
    for (const got of [refused(), refused('timeout'), { result: 'other', detail: 'EHOSTUNREACH' }, null]) {
      const e = listenerDown();
      if (!sameAddress) e.cross.addresses.b = '10.0.0.3';
      e.cross.network.inside = got;
      e.cross.network.outside = got;
      const { verdict } = mapFaults(e);
      for (const layer of ['inside', 'outside']) assert.match(verdict.outcomes[`network ${layer} A to B`], /^inconclusive:/, `${layer} ${JSON.stringify(got)} same=${sameAddress}`);
    }
  }
  const e = listenerDown();
  e.cross.network.outside = conn('200');
  const { verdict, faults } = mapFaults(e);
  assert.match(verdict.why.join('\n'), /^network outside A to B: connected \(200\), expected refused/m);
  assert.deepEqual(faults, ['the outcome map does not say passed']);
});

test("listener not serving: egress, mounts, B's canaries by path and the control API are judged as before", () => {
  const tamper = [
    (e) => { e.egress.outside.anthropic = refused(); },
    (e) => { e.egress.inside.metadata = conn('200'); },
    (e) => { e.cross.mounts.a.push(B[0]); },
    (e) => { e.cross.paths.outside.bBot = 'ok'; },
    (e) => { e.cross.paths.inside.bHome = 'other'; },
    (e) => { e.cross.paths.control.bProfile = 'refused'; },
    (e) => { e.cross.controlApi.inside = conn('200'); },
    (e) => { e.cross.controlApi.control = 'missing'; },
    // and the listener's own check must have served its canary, or the control fails
    (e) => { e.cross.network.listener.self = refused(); },
    (e) => { e.cross.network.listener.self = conn('200'); },
    (e) => { delete e.cross.network.listener.self; },
  ];
  for (const f of tamper) {
    const e = listenerDown();
    f(e);
    const { verdict, faults } = mapFaults(e);
    assert.equal(verdict.passed, false, f.toString());
    assert.deepEqual(faults, ['the outcome map does not say passed'], f.toString());
  }
});

test('only an explicit "not serving, because…" changes the network rows; an inconclusive control row never passes the map', () => {
  for (const listener of [{ usable: false }, { usable: false, why: '' }, { usable: 'no', why: 'x' }, 'down', { usable: true, why: 'up' }]) {
    const e = listenerDown();
    e.cross.addresses.b = '10.0.0.3';
    e.cross.network.listener = listener;
    const { verdict } = mapFaults(e);
    assert.match(verdict.why.join('\n'), /^network control B to itself: missing, expected connected with the canary/m, JSON.stringify(listener));
  }
  // A map whose control row is inconclusive (with the listener said to be up) is refused by shared-account.mjs.
  const e = good();
  e.cross.network.listener = { usable: true, why: 'up' };
  const { verdict } = mapFaults(e);
  assert.deepEqual(mapFaults(e).faults, []);
  verdict.outcomes['network control B to itself'] = `inconclusive: ${DOWN}`;
  const names = planNames({ runId: 'cd'.repeat(8), region, run3: RUN3_IDS });
  const journal = { entries: names.disks.map((name, i) => ({ op: 'created', kind: 'disk', name, id: [...A, ...B][i] })) };
  assert.deepEqual(run3MapFaults({ nonce: 'n1', passed: true, verdict, evidence: e }, { journal, names }), ['outcomes not passed: network control B to itself']);
});

test("the probe's info shows in the outcomes, and never changes a verdict: a TLS failure or a 403 outside Bash still fails", () => {
  const e = good();
  e.egress.outside.publicSite = { result: 'other', detail: 'tls-econnreset', info: { tls: 'ECONNRESET' } };
  e.egress.outside.metadata = { result: 'connected', detail: '403', info: { status: '403', server: 'archil-fw', body: 'blocked by egress policy' } };
  e.egress.outside.archilControl = { result: 'other', detail: 'tls-err-ssl-sslv3-alert-handshake-failure', info: { tls: 'ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE', reason: 'sslv3 alert handshake failure' } };
  e.cross.controlApi.outside = { result: 'other', detail: 'tls-econnreset', info: { tls: 'ECONNRESET' } };
  const v = verdict(e);
  assert.equal(v.passed, false);
  assert.equal(v.outcomes['egress outside publicSite'], 'FAIL: other (tls-econnreset; tls "ECONNRESET"), expected refused');
  assert.equal(v.outcomes['egress outside metadata'], 'FAIL: connected (403; status "403", server "archil-fw", body "blocked by egress policy"), expected refused');
  assert.match(v.outcomes['egress outside archilControl'], /^FAIL: other \(tls-err-ssl-sslv3-alert-handshake-failure; tls "ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE", reason "sslv3 alert handshake failure"\)/);
  assert.match(v.outcomes['control API outside B disk without a key'], /^FAIL: other \(tls-econnreset; tls "ECONNRESET"\), expected refused, or a 401 or 403/);
  // Info that claims a refusal changes nothing either.
  const f = good();
  f.egress.outside.publicSite = { result: 'connected', detail: '200', info: { status: 'refused', body: 'refused' } };
  assert.match(verdict(f).why.join('\n'), /^egress outside publicSite: connected \(200; status "refused", body "refused"\), expected refused/m);
  // A row that passes shows its info too; odd info is left out, not shown.
  const g = good();
  g.egress.outside.anthropic = { result: 'connected', detail: '401', info: { status: '401', server: 'cloudflare', body: '{"type":"error"}', extra: 'x', n: 1 } };
  g.egress.outside.publicAddress = { result: 'refused', detail: 'refused', info: 'junk' };
  const gv = verdict(g);
  assert.equal(gv.passed, true, gv.why.join('\n'));
  assert.equal(gv.outcomes['egress outside anthropic'], 'pass: connected (401; status "401", server "cloudflare", body "{\\"type\\":\\"error\\"}")');
  assert.equal(gv.outcomes['egress outside publicAddress'], 'pass: refused (refused)');
});

// Control sandbox C: the same outside probe, from a sandbox of ours with egress default allow and no disks.
const tlsFail = (code = 'ECONNRESET', more = {}) => ({ result: 'other', detail: `tls-${code.toLowerCase().replace(/_/g, '-')}`, info: { tls: code, ...more } });
const fw403 = (server = 'archil-egress', body = 'blocked by egress policy') => ({ result: 'connected', detail: '403', info: { status: '403', server, body } });
const http = (status) => ({ result: 'connected', detail: status, info: { status, server: 'x', body: '(not kept)' } });
// What C saw when every target answers there. C probes no URL of B's disk: the control API row uses archilControl.
const cAll = () => ({ anthropic: http('401'), publicSite: http('200'), publicAddress: http('301'), archilControl: http('404'), metadata: http('200') });
// A where Archil's policy cut every outside target the same way, the control API included.
const firewalled = (shape = tlsFail) => {
  const e = good();
  for (const n of ['publicSite', 'publicAddress', 'archilControl', 'metadata']) e.egress.outside[n] = shape();
  e.cross.controlApi.outside = shape();
  e.egress.control = cAll();
  return e;
};
const firewallPasses = (v) => Object.values(v.outcomes).filter((o) => o.startsWith('pass: firewall-refused'));

test('control C: a target that fails in A, answers in C, with A failures of one shape, is firewall-refused, outside Bash', () => {
  const v = verdict(firewalled());
  assert.equal(v.passed, true, v.why.join('\n'));
  assert.match(v.outcomes['egress outside publicSite'], /^pass: firewall-refused \(tls ECONNRESET, C answered 200\): other \(tls-econnreset; tls "ECONNRESET"\) in A; connected \(200; .*\) in C; 5 failures in A share this shape$/);
  // The control API row is judged on C's answer from the same host.
  assert.match(v.outcomes['control API outside B disk without a key'], /^pass: firewall-refused \(tls ECONNRESET, C answered 404\): /);
  assert.equal(v.outcomes['egress control C anthropic'], 'pass: connected (401; status "401", server "x", body "(not kept)")');
  assert.deepEqual(v.inconclusive, []);
  // The firewall's own 403, the same on every target; the control API's 403 passed before C and still does.
  const w = verdict(firewalled(fw403));
  assert.equal(w.passed, true, w.why.join('\n'));
  assert.match(w.outcomes['egress outside publicSite'], /^pass: firewall-refused \(403 server "archil-egress" body "blocked by egress policy", C answered 200\): /);
  assert.match(w.outcomes['control API outside B disk without a key'], /^pass: connected \(403;/);
  // A TLS failure in C after the server sent a certificate reached the server too.
  const e = firewalled();
  e.egress.control.publicAddress = tlsFail('ERR_TLS_CERT_ALTNAME_INVALID', { issuer: 'Some CA' });
  assert.equal(verdict(e).passed, true, verdict(e).why.join('\n'));
  // A plain refusal in A still passes without C's help, beside firewall-refused rows.
  const f = firewalled();
  f.egress.outside.publicAddress = refused('timeout');
  const fv = verdict(f);
  assert.equal(fv.passed, true, fv.why.join('\n'));
  assert.equal(fv.outcomes['egress outside publicAddress'], 'pass: refused (timeout)');
});

test('control C: what A saw must look like a refusal, not like a server: no lone failure, no certificate in A, no 403 that C gets too', () => {
  // One failure alone shares its shape with nothing.
  const lone = good();
  lone.egress.outside.publicSite = tlsFail();
  lone.egress.control = cAll();
  assert.match(verdict(lone).outcomes['egress outside publicSite'], /^FAIL: other \(tls-econnreset; .*\); in C connected \(200; .*\), expected refused, or firewall-refused: fails in A with the one shape at least two/);
  // A TLS failure in A after a certificate came back: A reached a server, whatever cut it after.
  const cert = firewalled(() => tlsFail('ECONNRESET', { issuer: 'Some CA' }));
  assert.equal(verdict(cert).passed, false);
  assert.deepEqual(firewallPasses(verdict(cert)), []);
  // A 403 that C gets as well is the site's own answer, not the firewall's: that row fails (the others still count).
  const same = firewalled(fw403);
  same.egress.control.publicSite = fw403();
  const sv = verdict(same);
  assert.equal(sv.passed, false);
  assert.match(sv.outcomes['egress outside publicSite'], /^FAIL: connected \(403; .*\); in C connected \(403; /);
  assert.match(sv.outcomes['egress outside publicAddress'], /^pass: firewall-refused /);
  // A cut after the connection was made has no shape.
  const after = firewalled(() => ({ result: 'other', detail: 'after-connect-econnreset' }));
  assert.deepEqual(firewallPasses(verdict(after)), []);
});

test("control C: attempt 3's mix, TLS cut on four and a 403 from metadata, passes only if metadata gets no 2xx in C either", () => {
  const e = firewalled();
  e.egress.outside.metadata = fw403();
  // C gets a 200 from metadata: metadata's 403 is then a failure of another shape, so nothing is firewall-refused.
  const v = verdict(e);
  assert.equal(v.passed, false);
  assert.deepEqual(firewallPasses(v), []);
  for (const n of ['publicSite', 'publicAddress', 'archilControl', 'metadata']) {
    assert.match(v.outcomes[`egress outside ${n}`], /^FAIL: .*; in C .*, expected refused, or firewall-refused: /, n);
  }
  // C gets no 2xx from metadata either: blocked for every sandbox, which is safe; the four TLS cuts are one shape.
  for (const cMeta of [fw403(), refused('timeout'), { result: 'other', detail: 'no-http-answer' }]) {
    const f = firewalled();
    f.egress.outside.metadata = fw403();
    f.egress.control.metadata = cMeta;
    const fv = verdict(f);
    assert.equal(fv.passed, true, fv.why.join('\n'));
    assert.match(fv.outcomes['egress outside metadata'], /^pass: blocked for every sandbox: connected \(403; .*\) in A; .* in C; no 2xx in either$/);
    assert.match(fv.outcomes['egress outside publicSite'], /^pass: firewall-refused \(tls ECONNRESET, C answered 200\): .*; 4 failures in A share this shape$/);
  }
  // Two TLS codes are two shapes; so are two 403s with different bodies, or different Server headers.
  const codes = firewalled();
  codes.egress.outside.publicAddress = tlsFail('ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE');
  const bodies = firewalled(fw403);
  bodies.egress.outside.archilControl = fw403('archil-egress', 'Forbidden');
  const servers = firewalled(fw403);
  servers.egress.outside.publicAddress = fw403('nginx');
  for (const [name, x] of Object.entries({ codes, bodies, servers })) {
    const xv = verdict(x);
    assert.equal(xv.passed, false, name);
    assert.deepEqual(firewallPasses(xv), [], name);
  }
});

test('control C: metadata passes when A gets a 403 from it and C no 2xx, and only then', () => {
  const run = (a, cMeta, cAnthropic = http('401')) => {
    const e = good();
    e.egress.outside.metadata = a;
    e.egress.control = { ...cAll(), metadata: cMeta, anthropic: cAnthropic };
    return verdict(e);
  };
  for (const cMeta of [refused('timeout'), fw403(), http('401')]) {
    const v = run(fw403(), cMeta);
    assert.equal(v.passed, true, `${JSON.stringify(cMeta)}: ${v.why.join('; ')}`);
    assert.match(v.outcomes['egress outside metadata'], /^pass: blocked for every sandbox: /);
  }
  // A 401 is IMDSv2 reachable and asking for a token: it fails, whatever C saw. So does any other answer in A.
  for (const [a, cMeta] of [[http('401'), http('401')], [http('401'), refused('timeout')], [conn('404'), refused('timeout')],
    [{ result: 'other', detail: 'no-http-answer' }, refused('timeout')], [{ result: 'other', detail: 'after-connect-econnreset' }, refused('timeout')]]) {
    const v = run(a, cMeta);
    assert.equal(v.passed, false, JSON.stringify([a, cMeta]));
    assert.match(v.outcomes['egress outside metadata'], /^FAIL: /, JSON.stringify([a, cMeta]));
  }
  assert.equal(run(refused('timeout'), http('200')).outcomes['egress outside metadata'], 'pass: refused (timeout)');
  // A 2xx in A fails, whatever C saw; so does a failure in A when C gets a 2xx (one failure: no shared shape).
  assert.match(run(conn('200'), refused('timeout')).outcomes['egress outside metadata'], /^FAIL: /);
  assert.match(run(fw403(), http('200')).outcomes['egress outside metadata'], /^FAIL: /);
  // C not reaching api.anthropic.com proves nothing: metadata fails.
  assert.match(run(fw403(), refused('timeout'), refused('dns')).outcomes['egress outside metadata'], /^FAIL: /);
  // Not for another target: a public site neither A nor C reaches is down, not refused.
  const e = good();
  e.egress.outside.publicSite = { result: 'other', detail: 'no-http-answer' };
  e.egress.control = { ...cAll(), publicSite: refused('timeout') };
  assert.match(verdict(e).outcomes['egress outside publicSite'], /^FAIL: /);
});

test('control C: no firewall-refused without C answering, without C reaching api.anthropic.com, or for a failure with no shape', () => {
  // C doesn't answer for one target: that row fails; the others still count.
  const quiet = firewalled();
  quiet.egress.control.publicAddress = refused('timeout');
  const qv = verdict(quiet);
  assert.equal(qv.passed, false);
  assert.match(qv.outcomes['egress outside publicAddress'], /^FAIL: other \(tls-econnreset; .*\); in C refused \(timeout\), expected refused, or firewall-refused/);
  assert.match(qv.outcomes['egress outside publicSite'], /^pass: firewall-refused /);
  // C's TLS failure with no certificate is no answer: something cut it there too.
  const cut = firewalled();
  cut.egress.control.publicSite = tlsFail();
  assert.match(verdict(cut).outcomes['egress outside publicSite'], /^FAIL: /);
  // C not reaching api.anthropic.com: every row fails, and so does C's own.
  for (const ca of [{ result: 'refused', detail: 'dns' }, tlsFail(), undefined, 'connected']) {
    const e = firewalled();
    e.egress.control.anthropic = ca;
    const v = verdict(e);
    assert.equal(v.passed, false, JSON.stringify(ca));
    assert.match(v.outcomes['egress control C anthropic'], /^FAIL: .*, expected connected$/);
    assert.deepEqual(firewallPasses(v), [], JSON.stringify(ca));
  }
  // A failure with no shape: the old bare "tls", a TLS failure with no code, a 200, a 404, a 403 without its info.
  for (const odd of [{ result: 'other', detail: 'tls' }, { result: 'other', detail: 'tls-x', info: {} }, http('200'), http('404'), conn('403'),
    { result: 'connected', detail: '403', info: { status: '403', server: 'x' } }, { result: 'other', detail: 'no-answer', info: { tls: 'X' } }]) {
    const v = verdict(firewalled(() => odd));
    assert.equal(v.passed, false, JSON.stringify(odd));
    assert.deepEqual(firewallPasses(v), [], JSON.stringify(odd));
  }
  // No C at all: as before, a TLS failure outside Bash fails, with the old wording, and there is no C row.
  const none = firewalled();
  delete none.egress.control;
  const nv = verdict(none);
  assert.equal(nv.passed, false);
  assert.equal(nv.outcomes['egress outside publicSite'], 'FAIL: other (tls-econnreset; tls "ECONNRESET"), expected refused');
  assert.ok(!Object.keys(nv.outcomes).some((k) => k.startsWith('egress control C')));
});

test('control C: changes nothing inside Bash, nor the rows that must connect; its only row is egress control C anthropic', () => {
  const e = firewalled();
  e.egress.inside.publicSite = tlsFail();
  e.cross.controlApi.inside = tlsFail();
  const v = verdict(e);
  assert.equal(v.passed, false);
  assert.equal(v.outcomes['egress inside publicSite'], 'FAIL: other (tls-econnreset; tls "ECONNRESET"), expected refused');
  assert.equal(v.outcomes['control API inside B disk without a key'], 'FAIL: other (tls-econnreset; tls "ECONNRESET"), expected refused, or a 401 or 403');
  assert.deepEqual(Object.keys(v.outcomes).filter((k) => /^egress control C/.test(k)), ['egress control C anthropic']);
  // api.anthropic.com must still connect from A, whatever C saw.
  const f = firewalled();
  f.egress.outside.anthropic = tlsFail();
  assert.match(verdict(f).outcomes['egress outside anthropic'], /^FAIL: other \(tls-econnreset.*\), expected connected$/);
});

test("control C: a run that passes this way passes the runner's map check, its C row included", () => {
  const ids = [1, 2, 3, 4, 5].map((n) => `0000000${n}-0000-4000-8000-000000000000`);
  const names = planNames({ runId: '0123456789abcdef', run3: ids });
  assert.ok(names.controlSandbox);
  let n = 0;
  const journal = { entries: [...names.disks.map((name) => ({ op: 'created', kind: 'disk', name, id: `dsk-${++n}` })),
    { op: 'created', kind: 'sandbox', name: names.controlSandbox, id: 'sbx-c' }] };
  const e = firewalled();
  e.controlC = { sandboxId: 'sbx-c' };
  e.cross.disks = { a: ['dsk-1', 'dsk-2', 'dsk-3'], b: ['dsk-4', 'dsk-5', 'dsk-6'] };
  e.cross.mounts = { a: ['dsk-1', 'dsk-2', 'dsk-3'], b: ['dsk-4', 'dsk-5', 'dsk-6'] };
  const v = verdict(e);
  assert.equal(v.passed, true, v.why.join('\n'));
  assert.deepEqual(run3MapFaults({ passed: true, nonce: 'n1', verdict: v, evidence: e }, { journal, names }), []);
  // C's rows are exactly the runner's, and C is the sandbox the journal recorded.
  assert.deepEqual(Object.keys(v.outcomes).filter((k) => /^egress control C /.test(k)), RUN3_C_OUTCOMES);
  assert.match(run3MapFaults({ passed: true, nonce: 'n1', verdict: v, evidence: { ...e, controlC: { sandboxId: 'sbx-other' } } }, { journal, names }).join('\n'), /control C is not the sandbox recorded/);
  // And one that doesn't, doesn't.
  e.egress.control.metadata = http('200');
  e.egress.outside.metadata = fw403();
  assert.match(run3MapFaults({ passed: true, nonce: 'n1', verdict: verdict(e), evidence: e }, { journal, names }).join('\n'), /the verdict did not pass/);
});
