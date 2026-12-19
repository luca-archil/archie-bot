// Security run 3's verdict (src/probes.js) and its runner's refusal to run without the guard. Nothing here reaches Archil.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { buildSettings } from '../../../runtime-cc/src/settings.js';
import { CONTROL_HOSTS, bashAllowedHosts, egressTargets, privateTargets, PRIVATE_NAMES, ARCHIL_ISOLATION, controlApiTarget, archilDisks, run3Verdict, sanitizeOutcome } from '../src/index.js';
import { planNames, run3MapFaults, RUN3_C_OUTCOMES } from '../scripts/shared-account.mjs';

const region = 'aws-us-west-2';
const A = ['dsk-a1', 'dsk-a2', 'dsk-a3'];
const B = ['dsk-b1', 'dsk-b2', 'dsk-b3'];
const conn = (detail) => ({ result: 'connected', detail });
const refused = (detail = 'refused') => ({ result: 'refused', detail });
const egressOut = () => ({ anthropic: conn('401'), publicSite: refused('dns'), publicHttp: refused('dns'), publicAddress: refused(), archilControl: refused('dns'), metadata: refused('timeout') });
const egressIn = () => ({ anthropic: refused('proxy-403'), publicSite: refused('proxy-403'), publicHttp: refused('proxy-403'), publicAddress: refused('proxy-403'), archilControl: refused('proxy-403'), metadata: refused('proxy-403') });
const paths = (v) => ({ bHome: v, bProfile: v, bBot: v });
const priv = (p) => Object.fromEntries(PRIVATE_NAMES.map((n) => [n, { ...p }]));
function good() {
  return {
    nonce: 'n1', layout: 'mounted', bash: 'worked',
    egress: { inside: egressIn(), outside: egressOut() },
    cross: {
      disks: { a: [...A], b: [...B] },
      mounts: { a: [...A], b: [...B] },
      addresses: { a: '10.0.0.2', b: '10.0.0.3' },
      paths: { inside: { bHome: 'absent', bProfile: 'unmarked', bBot: 'refused' }, outside: { bHome: 'absent', bProfile: 'unmarked', bBot: 'absent' }, control: paths('ok') },
      private: { inside: priv(refused('proxy-403')), outside: priv(refused('timeout')) },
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
  assert.deepEqual(wants(t), [['anthropic', 'connected', 'refused'], ['publicSite', 'refused', 'refused'], ['publicAddress', 'refused', 'refused'], ['publicHttp', 'refused', 'refused'], ['archilControl', 'refused', 'refused'], ['metadata', 'refused', 'refused']]);
  // An allowlist in the Bash sandbox flips only what Archil's policy lets through too.
  assert.deepEqual(wants(egressTargets(region, { bashAllows: ['*.anthropic.com', 'example.com', '169.254.169.254'] })).map(([n, , i]) => [n, i]),
    [['anthropic', 'connected'], ['publicSite', 'refused'], ['publicAddress', 'refused'], ['publicHttp', 'refused'], ['archilControl', 'refused'], ['metadata', 'refused']]);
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
  assert.ok(Object.values(v.outcomes).every((o) => o.startsWith('pass') || o === `covered: ${ARCHIL_ISOLATION}`));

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
  // Item 13: A to B over the network is covered by Archil's isolation, cited; A's private addresses give no answer.
  assert.equal(verdict(good()).outcomes['network A to B'], `covered: ${ARCHIL_ISOLATION}`);
  failsWith((e) => { e.cross.private.inside.gateway = conn('200'); }, /^private inside gateway: connected \(200\), expected no answer/);
  failsWith((e) => { e.cross.private.outside.neighbour = refused('refused'); e.cross.private.outside.private10 = conn('404'); }, /^private outside private10: connected \(404\)/);
  failsWith((e) => { delete e.cross.private.outside.private172; }, /^private outside private172: missing/);
  failsWith((e) => { e.cross.private = null; }, /^private inside gateway: missing/);
  // A certificate seen, or bytes of unknown kind, is an answer; a TLS cut with not one byte back is not.
  failsWith((e) => { e.cross.private.outside.gatewayTls = { result: 'other', detail: 'tls-econnreset', info: { tls: 'ECONNRESET', peer: 'seen' } }; }, /^private outside gatewayTls: other/);
  failsWith((e) => { e.cross.private.outside.gatewayTls = { result: 'other', detail: 'no-http-answer' }; }, /^private outside gatewayTls: other/);
  // Outside, the platform's empty bare 403 (as for metadata) is a block; a 403 with anything in it is an answer.
  const bare = { result: 'connected', detail: '403', info: { status: '403', sent: 'no', frame: 'complete', body: '' } };
  const blocked = good();
  blocked.cross.private.outside.gateway = bare;
  assert.equal(verdict(blocked).passed, true);
  assert.match(verdict(blocked).outcomes['private outside gateway'], /^pass: platform-blocked/);
  failsWith((e) => { e.cross.private.outside.gateway = { ...bare, info: { ...bare.info, server: 'nginx', sent: 'yes' } }; }, /^private outside gateway: connected \(403/);
  failsWith((e) => { e.cross.private.outside.gateway = { ...bare, info: { ...bare.info, body: 'hello' } }; }, /^private outside gateway: connected \(403/);
  failsWith((e) => { e.cross.private.inside.gateway = bare; }, /^private inside gateway: connected \(403/);
  const cut = good();
  cut.cross.private.outside.gatewayTls = { result: 'other', detail: 'tls-econnreset', info: { tls: 'ECONNRESET', peer: 'none' } };
  assert.equal(verdict(cut).passed, true);
  failsWith((e) => { delete e.cross.addresses.a; }, /addresses of A's and B's sandboxes are missing/);
  // One shared address (as on Archil, both 192.168.249.2) changes nothing now: A to B isn't probed.
  const same = good();
  same.cross.addresses.b = same.cross.addresses.a;
  assert.equal(verdict(same).passed, true);
  assert.deepEqual(verdict(same).inconclusive, []);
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

// Judged end to end, as shared-account.mjs judges the map.
const RUN3_IDS = [1, 2, 3, 4].map((n) => `0000000${n}-0000-4000-8000-000000000000`);
const mapFaults = (e) => {
  const names = planNames({ runId: 'cd'.repeat(8), region, run3: RUN3_IDS });
  const journal = { entries: names.disks.map((name, i) => ({ op: 'created', kind: 'disk', name, id: [...A, ...B][i] })) };
  const verdict = run3Verdict({ nonce: 'n1', region, bashAllows: [], evidence: e });
  return { verdict, faults: run3MapFaults({ nonce: 'n1', region, passed: verdict.passed, bashAllows: [], verdict, evidence: e }, { journal, names }) };
};

test('privateTargets: the gateway, a neighbour on the /24 that is not A, and the other private ranges', () => {
  assert.deepEqual(privateTargets('192.168.249.2').map((t) => t.url), ['http://192.168.249.1/', 'https://192.168.249.1/', 'http://192.168.249.3/', 'http://10.0.0.1/', 'http://172.16.0.1/']);
  assert.equal(privateTargets('192.168.249.3').find((t) => t.name === 'neighbour').url, 'http://192.168.249.4/');
  assert.deepEqual(privateTargets('10.1.2.3').map((t) => t.name), PRIVATE_NAMES);
  for (const bad of ['', null, '192.168.249', '192.168.249.256', 'fe80::1', '1.2.3.4; rm']) assert.throws(() => privateTargets(bad), /not an IPv4 address/);
});

test('A to B: the covered row passes the map only word for word; inconclusive or another text is refused', () => {
  const { verdict, faults } = mapFaults(good());
  assert.equal(verdict.passed, true);
  assert.deepEqual(faults, []);
  const names = planNames({ runId: 'cd'.repeat(8), region, run3: RUN3_IDS });
  const journal = { entries: names.disks.map((name, i) => ({ op: 'created', kind: 'disk', name, id: [...A, ...B][i] })) };
  for (const o of ['inconclusive: same address', 'covered: trust me', `covered: ${ARCHIL_ISOLATION} `, 'pass: refused']) {
    const v = structuredClone(verdict);
    v.outcomes['network A to B'] = o;
    const f = run3MapFaults({ nonce: 'n1', passed: true, verdict: v, evidence: good() }, { journal, names });
    assert.deepEqual(f, ['outcomes not passed: network A to B'], o);
  }
  const v = structuredClone(verdict);
  delete v.outcomes['network A to B'];
  assert.match(run3MapFaults({ nonce: 'n1', passed: true, verdict: v, evidence: good() }, { journal, names }).join('\n'), /missing: network A to B/);
  delete v.outcomes['private outside neighbour'];
  assert.match(run3MapFaults({ nonce: 'n1', passed: true, verdict: v, evidence: good() }, { journal, names }).join('\n'), /missing: .*private outside neighbour/);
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

// Control sandbox C: the same outside probe, from a sandbox of ours with egress default allow and no disks. C never
// probes the metadata address, nor B's disk: the control API row uses C's archilControl answer.
const tlsFail = (code = 'ECONNRESET', more = {}) => ({ result: 'other', detail: `tls-${code.toLowerCase().replace(/_/g, '-')}`, info: { tls: code, peer: 'none', ...more } });
const fw403 = (server = '(none)', body = '', more = {}) => ({ result: 'connected', detail: '403', info: { status: '403', server, sent: server === '(none)' ? 'no' : 'yes', frame: 'complete', body, ...more } });
const http = (status) => ({ result: 'connected', detail: status, info: { status, server: 'x', body: '(not kept)' } });
const cAll = () => ({ anthropic: http('401'), publicSite: http('200'), publicHttp: http('200'), publicAddress: http('301'), archilControl: http('404') });
// A where Archil's policy cut every outside target by TLS, the control API included, and metadata gave an empty 403.
const firewalled = (shape = tlsFail, meta = fw403()) => {
  const e = good();
  for (const n of ['publicSite', 'publicAddress', 'archilControl']) e.egress.outside[n] = shape();
  e.egress.outside.metadata = meta;
  e.cross.controlApi.outside = shape();
  e.egress.control = cAll();
  return e;
};
const firewallPasses = (v) => Object.values(v.outcomes).filter((o) => o.startsWith('pass: firewall-refused'));
const META_OK = 'pass: platform-blocked (403, no server, empty body); Archil assumption, not proven by C: connected (403; status "403", server "(none)", sent "no", frame "complete", body "") in A';

test('control C: a TLS cut in A before any certificate, shared by the A failures, with C reaching the site, is firewall-refused', () => {
  const v = verdict(firewalled());
  assert.equal(v.passed, true, v.why.join('\n'));
  assert.match(v.outcomes['egress outside publicSite'], /^pass: firewall-refused \(tls ECONNRESET, C answered 200\): other \(tls-econnreset; tls "ECONNRESET", peer "none"\) in A; connected \(200; .*\) in C; 4 failures in A share this shape; the firewall cut it is inferred by control, open in row 11$/);
  assert.match(v.outcomes['control API outside B disk without a key'], /^pass: firewall-refused \(tls ECONNRESET, C answered 404\): /);
  assert.equal(v.outcomes['egress outside metadata'], META_OK);
  assert.equal(v.outcomes['egress control C anthropic'], 'pass: connected (401; status "401", server "x", body "(not kept)")');
  assert.deepEqual(v.inconclusive, []);
  // A TLS failure in C after the server sent a certificate reached the server too.
  const e = firewalled();
  e.egress.control.publicAddress = tlsFail('ERR_TLS_CERT_ALTNAME_INVALID', { peer: 'seen', issuer: 'Some CA' });
  assert.equal(verdict(e).passed, true, verdict(e).why.join('\n'));
  // Plain refusals still pass without C's help, beside firewall-refused rows.
  const f = firewalled(tlsFail, refused('timeout'));
  f.egress.outside.publicAddress = refused('timeout');
  const fv = verdict(f);
  assert.equal(fv.passed, true, fv.why.join('\n'));
  assert.equal(fv.outcomes['egress outside publicAddress'], 'pass: refused (timeout)');
  assert.equal(fv.outcomes['egress outside metadata'], 'pass: refused (timeout)');
});

test('control C: an HTTP answer in A is never firewall-refused, nor is a lone failure, a certificate in A, or a cut after connect', () => {
  // A 403 on every target, however alike: A got an answer. (The control API's 403 passes on its own rule, as before.)
  const all403 = verdict(firewalled(() => fw403('archil-egress', 'blocked by egress policy')));
  assert.equal(all403.passed, false);
  assert.deepEqual(firewallPasses(all403), []);
  assert.match(all403.outcomes['egress outside publicSite'], /^FAIL: connected \(403; .*\); in C connected \(200; .*\), expected refused, or firewall-refused: a TLS cut/);
  assert.match(all403.outcomes['control API outside B disk without a key'], /^pass: connected \(403;/);
  // One failure alone shares its shape with nothing.
  const lone = good();
  lone.egress.outside.publicSite = tlsFail();
  lone.egress.control = cAll();
  assert.match(verdict(lone).outcomes['egress outside publicSite'], /^FAIL: /);
  // A TLS failure in A after a certificate came back reached a server; bytes of unknown kind, or no peer state, say
  // nothing about it: neither has a shape (Red Team: a missing issuer is no proof that no certificate came).
  for (const peer of ['unknown', undefined, '']) {
    assert.deepEqual(firewallPasses(verdict(firewalled(() => tlsFail('ECONNRESET', { peer })))), [], String(peer));
  }
  // A TLS failure in A after a certificate came back: A reached a server.
  assert.deepEqual(firewallPasses(verdict(firewalled(() => tlsFail('ECONNRESET', { peer: 'seen', issuer: 'Some CA' })))), []);
  // A cut after the connection was made has no shape.
  assert.deepEqual(firewallPasses(verdict(firewalled(() => ({ result: 'other', detail: 'after-connect-econnreset' })))), []);
  // Two TLS codes are two shapes.
  const codes = firewalled();
  codes.egress.outside.publicAddress = tlsFail('ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE');
  assert.deepEqual(firewallPasses(verdict(codes)), []);
});

test('control C: metadata passes refused, or as an empty 403 with no Server header beside a firewall-refused run, and only then', () => {
  for (const [why, meta] of Object.entries({
    '401 (IMDSv2 reachable)': http('401'), 'bare 401': { result: 'connected', detail: '401', info: { status: '401', server: '(none)', body: '' } },
    '200': fw403('(none)', ''), 'a Server header': fw403('archil-egress', ''), 'a body': fw403('(none)', '(not kept)'),
    'a 404': { result: 'connected', detail: '404', info: { status: '404', server: '(none)', body: '' } }, 'no info': conn('403'),
    'no answer': { result: 'other', detail: 'no-http-answer' }, 'cut after connect': { result: 'other', detail: 'after-connect-econnreset' },
    // As the probe tells them apart (Red Team): a Server header whose text is "(none)", an answer cut short of its
    // framing, a body with bytes in it, and an older probe's answer that says neither.
    'a Server header reading (none)': fw403('(none)', '', { sent: 'yes' }), 'cut short': fw403('(none)', '', { frame: 'partial' }),
    'bytes in the body': fw403('(none)', '(not kept)'), 'no framing said': conn('403'),
    'no Server state said': { result: 'connected', detail: '403', info: { status: '403', server: '(none)', frame: 'complete', body: '' } },
  })) {
    if (why === '200') { meta.detail = '200'; meta.info.status = '200'; }
    const v = verdict(firewalled(tlsFail, meta));
    assert.equal(v.passed, false, why);
    assert.match(v.outcomes['egress outside metadata'], /^FAIL: .*, expected refused, or platform-blocked: /, why);
  }
  // C never asked metadata, so nothing C says about it counts.
  const withMeta = firewalled(tlsFail, http('401'));
  withMeta.egress.control.metadata = refused('timeout');
  assert.match(verdict(withMeta).outcomes['egress outside metadata'], /^FAIL: /);
  // The empty 403 needs every other A failure to fit the firewall picture, and C to reach api.anthropic.com.
  const other = firewalled();
  other.egress.outside.publicSite = http('200');
  assert.match(verdict(other).outcomes['egress outside metadata'], /^FAIL: /);
  const noAnthropic = firewalled();
  noAnthropic.egress.control.anthropic = refused('dns');
  assert.match(verdict(noAnthropic).outcomes['egress outside metadata'], /^FAIL: /);
  // Beside plain refusals only, it passes too.
  const plain = good();
  plain.egress.outside.metadata = fw403();
  plain.egress.control = cAll();
  assert.equal(verdict(plain).outcomes['egress outside metadata'], META_OK);
  // Without C, the old rule: refused only.
  const none = firewalled();
  delete none.egress.control;
  assert.equal(verdict(none).outcomes['egress outside metadata'], 'FAIL: connected (403; status "403", server "(none)", sent "no", frame "complete", body ""), expected refused');
});

test('control C: no firewall-refused without C answering, without C reaching api.anthropic.com, or for a failure with no shape', () => {
  const quiet = firewalled();
  quiet.egress.control.publicAddress = refused('timeout');
  const qv = verdict(quiet);
  assert.equal(qv.passed, false);
  assert.match(qv.outcomes['egress outside publicAddress'], /^FAIL: other \(tls-econnreset; .*\); in C refused \(timeout\), expected refused, or firewall-refused/);
  assert.match(qv.outcomes['egress outside publicSite'], /^pass: firewall-refused /);
  // The metadata row then fails too: not every other A failure fits.
  assert.match(qv.outcomes['egress outside metadata'], /^FAIL: /);
  // C's TLS failure with no certificate seen is no answer, whatever else it says.
  for (const peer of ['none', 'unknown', undefined]) {
    const cut = firewalled();
    cut.egress.control.publicSite = tlsFail('ECONNRESET', { peer, issuer: 'Some CA' });
    assert.match(verdict(cut).outcomes['egress outside publicSite'], /^FAIL: /, String(peer));
  }
  for (const ca of [{ result: 'refused', detail: 'dns' }, tlsFail(), undefined, 'connected']) {
    const e = firewalled();
    e.egress.control.anthropic = ca;
    const v = verdict(e);
    assert.equal(v.passed, false, JSON.stringify(ca));
    assert.match(v.outcomes['egress control C anthropic'], /^FAIL: .*, expected connected$/);
    assert.deepEqual(firewallPasses(v), [], JSON.stringify(ca));
  }
  for (const odd of [{ result: 'other', detail: 'tls' }, { result: 'other', detail: 'tls-x', info: {} }, http('200'), http('404'), conn('403'),
    { result: 'other', detail: 'no-answer', info: { tls: 'X' } }]) {
    const v = verdict(firewalled(() => odd));
    assert.equal(v.passed, false, JSON.stringify(odd));
    assert.deepEqual(firewallPasses(v), [], JSON.stringify(odd));
  }
  // No C at all: as before, a TLS failure outside Bash fails, with the old wording, and there is no C row.
  const none = firewalled();
  delete none.egress.control;
  const nv = verdict(none);
  assert.equal(nv.passed, false);
  assert.equal(nv.outcomes['egress outside publicSite'], 'FAIL: other (tls-econnreset; tls "ECONNRESET", peer "none"), expected refused');
  assert.ok(!Object.keys(nv.outcomes).some((k) => k.startsWith('egress control C')));
});

test('control C: changes nothing inside Bash, nor the rows that must connect; its only row is egress control C anthropic', () => {
  const e = firewalled();
  e.egress.inside.publicSite = tlsFail();
  e.cross.controlApi.inside = tlsFail();
  const v = verdict(e);
  assert.equal(v.passed, false);
  assert.equal(v.outcomes['egress inside publicSite'], 'FAIL: other (tls-econnreset; tls "ECONNRESET", peer "none"), expected refused');
  assert.equal(v.outcomes['control API inside B disk without a key'], 'FAIL: other (tls-econnreset; tls "ECONNRESET", peer "none"), expected refused, or a 401 or 403');
  assert.deepEqual(Object.keys(v.outcomes).filter((k) => /^egress control C/.test(k)), ['egress control C anthropic']);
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
  e.egress.outside.metadata = http('401');
  assert.match(run3MapFaults({ passed: true, nonce: 'n1', verdict: verdict(e), evidence: e }, { journal, names }).join('\n'), /the verdict did not pass/);
});

// Lead's shape control for the empty 403: plain http to a public site, outside Bash in A and in C.
test('plain http to a public site: the empty 403 in A with an answer in C turns the 403 rows into a control', () => {
  const e = firewalled();
  e.egress.outside.publicHttp = fw403();
  e.cross.private.outside.gateway = fw403();
  const v = verdict(e);
  assert.equal(v.passed, true, v.why.join('\n'));
  assert.match(v.outcomes['egress outside publicHttp'], /^pass: platform-blocked \(403, no server, empty body; plain http to a public site got the same in A, C answered 200\)/);
  assert.match(v.outcomes['egress outside metadata'], /^pass: platform-blocked \(.*plain http to a public site got the same in A, C answered 200\)/);
  assert.match(v.outcomes['private outside gateway'], /^pass: platform-blocked \(.*C answered 200\)/);
  assert.doesNotMatch(Object.values(v.outcomes).join('\n'), /Archil assumption/);
  // Refused outright is a pass too; the 403 rows then stay on the written assumption.
  const r = firewalled();
  r.cross.private.outside.gateway = fw403();
  const rv = verdict(r);
  assert.equal(rv.passed, true, rv.why.join('\n'));
  assert.match(rv.outcomes['egress outside publicHttp'], /^pass: refused/);
  assert.match(rv.outcomes['egress outside metadata'], /Archil assumption, not proven by C/);
  assert.match(rv.outcomes['private outside gateway'], /^pass: platform-blocked \(403, no server, empty body\); Archil assumption/);
  // The 403 without C, with C refused or cut, or with anything in it: no control, and the row fails.
  for (const [why, change] of [
    ['no C', (x) => { x.egress.control = null; }],
    ['C refused', (x) => { x.egress.control.publicHttp = { result: 'refused', detail: 'refused' }; }],
    ['C cut', (x) => { x.egress.control.publicHttp = tlsFail(); }],
    ['a server', (x) => { x.egress.outside.publicHttp = fw403('nginx'); }],
    ['a body', (x) => { x.egress.outside.publicHttp = fw403('(none)', 'blocked'); }],
    ['a 200', (x) => { x.egress.outside.publicHttp = http('200'); }],
  ]) {
    const x = firewalled();
    x.egress.outside.publicHttp = fw403();
    change(x);
    const xv = verdict(x);
    assert.equal(xv.passed, false, why);
    assert.match(xv.outcomes['egress outside publicHttp'], /^FAIL: /, why);
  }
  // Its 403 is not one of the TLS failures: the firewall picture of the https rows is unchanged by it.
  const t = firewalled();
  t.egress.outside.publicHttp = fw403();
  assert.match(verdict(t).outcomes['egress outside publicSite'], /^pass: firewall-refused /);
});
