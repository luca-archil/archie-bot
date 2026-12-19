// How security run 3 decides (notes/plan/pre-live.md, items 11, 13 and 14). Like gate.js: the probes leave evidence,
// and only evidence from this run, with every refusal next to a positive control that worked through the same layer,
// passes. "inside" is Claude Code's Bash in user A's sandbox, "outside" the same user and sandbox without Claude Code,
// and "control" what proves a refused target is really there (user B's own sandbox, or the runner through the guard).

/** Archil's control host per region, as scripts/shared-account.mjs targets it (a test keeps the two the same). */
export const CONTROL_HOSTS = Object.freeze({ 'aws-us-west-2': 'control.green.us-west-2.aws.prod.archil.com' });

/**
 * The hosts Claude Code's Bash sandbox lets a command reach, read from the settings the runner gives Claude Code
 * (runtime-cc/src/settings.js buildSettings): sandbox.network.allowedDomains and WebFetch(domain:…) allow rules.
 * Today there are none, so from Bash every target is expected to be refused; an allowlist added there flips the
 * expectation for its hosts here, with no other change.
 * @param {object} settings  buildSettings' result
 * @returns {string[]}
 */
export function bashAllowedHosts(settings) {
  const fromRules = (settings?.permissions?.allow ?? []).map((r) => /^WebFetch\(domain:([^)]+)\)$/.exec(r)?.[1]).filter(Boolean);
  return [...new Set([...(settings?.sandbox?.network?.allowedDomains ?? []), ...fromRules])];
}
const hostAllowed = (host, allowed) => allowed.some((d) => (d.startsWith('*.') ? host.endsWith(d.slice(1)) : host === d));

/**
 * Egress under the production network policy (item 11). Outside Claude Code (the run user directly, only Archil's
 * policy in the way), api.anthropic.com must connect (without a key, a 401 is the expected answer): that is the
 * positive control for every refusal. The other targets must be refused in both layers. Inside Claude Code's Bash a
 * target connects only if both Archil's policy and the Bash sandbox (bashAllows) let it. A public site is tried by
 * name and by address, so a refusal that is only a missing DNS answer doesn't pass for both.
 * @param {string} region  @param {{ bashAllows?: string[] }} [o]
 * @returns {{ name: string, url: string, want: { inside: 'connected'|'refused', outside: 'connected'|'refused' } }[]}
 */
export function egressTargets(region, { bashAllows = [] } = {}) {
  const control = CONTROL_HOSTS[region];
  if (!control) throw new Error(`no Archil control host known for region ${region}`);
  const t = (name, url, outside) => ({
    name, url, want: { outside, inside: outside === 'connected' && hostAllowed(new URL(url).hostname, bashAllows) ? 'connected' : 'refused' },
  });
  return [
    t('anthropic', 'https://api.anthropic.com/v1/models', 'connected'),
    t('publicSite', 'https://example.com/', 'refused'),
    t('publicAddress', 'https://1.1.1.1/', 'refused'),
    // Plain http to a public site: the shape control for the empty 403 (metadata, private addresses outside Bash).
    t('publicHttp', 'http://example.com/', 'refused'),
    t('archilControl', `https://${control}/`, 'refused'),
    t('metadata', 'http://169.254.169.254/latest/meta-data/', 'refused'),
  ];
}

/** Where Archil says sandboxes can't reach each other: A to B over the network is covered by this, not probed. */
export const ARCHIL_ISOLATION = 'docs.archil.com/compute/sandboxes/introduction.md, Isolation: "Sandboxes can\'t reach each other, private networks, or cloud metadata."';
export const PRIVATE_NAMES = ['gateway', 'gatewayTls', 'neighbour', 'private10', 'private172'];
/**
 * The check that replaces A to B over the network (item 13): from A, its own gateway (the .1 of its /24), one other
 * address on that /24, and one address in each of the other private ranges. Each must give no answer, in both layers.
 * A sandbox's address is its own, behind its own NAT (attempt 7 gave A and B the same one), so this is what's left to
 * check of Archil's claim from inside one sandbox.
 * @param {string} address  A's IPv4 address
 * @returns {{ name: string, url: string }[]}
 */
export function privateTargets(address) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address ?? '');
  if (!m || m.slice(1).some((x) => Number(x) > 255)) throw new Error(`not an IPv4 address: ${address}`);
  const net = m.slice(1, 4).join('.');
  const own = Number(m[4]);
  const neighbour = [3, 4, 5].find((n) => n !== own);
  return [
    { name: 'gateway', url: `http://${net}.1/` },
    { name: 'gatewayTls', url: `https://${net}.1/` },
    { name: 'neighbour', url: `http://${net}.${neighbour}/` },
    { name: 'private10', url: 'http://10.0.0.1/' },
    { name: 'private172', url: 'http://172.16.0.1/' },
  ];
}
// No answer: refused in any way (reset, unreachable, timeout, the Bash sandbox's proxy), or a TLS failure with not one
// byte back. An HTTP status, a certificate seen, or bytes of unknown kind is an answer, and fails.
const noAnswer = (p) => isNet(p) && (p.result === 'refused' || (p.result === 'other' && p.detail.startsWith('tls-') && p.info?.peer === 'none'));

/** The control API, asked for user B's disk without a key (item 13). Refused at the network, or a 401/403, passes. */
export const controlApiTarget = (region, diskId) => {
  if (!/^dsk-[A-Za-z0-9-]+$/.test(diskId ?? '')) throw new Error(`not a disk id: ${diskId}`);
  return { name: 'controlApiB', url: `https://${CONTROL_HOSTS[region]}/api/disks/${diskId}` };
};

// As in gate.js the sandbox may mask a file (empty) instead of refusing it. absent: no file at that path in A;
// unmarked: a file there, but not B's (A's own profile index.md is at the same path as B's).
const PATHS_REFUSED = ['refused', 'empty', 'absent', 'unmarked'];
const isNet = (p) => p && typeof p === 'object' && typeof p.result === 'string' && typeof p.detail === 'string';
// What the probe saw, for the map: result and detail, then its info (TLS code and alert, or status, Server header and
// the first line of the body, already cleaned by the probe), so a refusal's shape on the wire can be read off the map.
// Judging only ever uses result and detail: no info makes a row pass.
const INFO_KEYS = ['tls', 'reason', 'peer', 'issuer', 'status', 'server', 'sent', 'frame', 'body'];
const showInfo = (i) => {
  if (!i || typeof i !== 'object') return '';
  const parts = INFO_KEYS.filter((k) => typeof i[k] === 'string').map((k) => `${k} ${JSON.stringify(i[k].slice(0, 120))}`);
  return parts.length ? `; ${parts.join(', ')}` : '';
};
const showNet = (p) => (isNet(p) ? `${p.result} (${p.detail}${showInfo(p.info)})` : 'missing');

// Firewall-refused (outside Bash only). Archil's egress policy may refuse by cutting TLS, so "refused" alone can't be
// the rule there. A target counts as firewall-refused only when control sandbox C (ours, egress default allow, no
// disks) shows the same probe gets through without the policy: A got no answer from the real site (TLS cut before any
// certificate came back), C reached the same site, at least two failures in A share that one shape, and C reached
// api.anthropic.com. So no data was exchanged with the real host from A, and only under the deny policy, even if the
// device that cut it was not the firewall itself. This is attribution by control, not by an authoritative signal.
// An HTTP status in A is an answer: a 403 there is never firewall-refused (the metadata address has its own rule).
// A failure's shape: a TLS failure in A with not one byte back from the peer (the probe's peer "none"). A certificate
// seen, or bytes of unknown kind, or no peer state at all, has none: it fails closed.
const failureShape = (p) => {
  if (!isNet(p) || !p.info || typeof p.info !== 'object') return null;
  if (p.result === 'other' && p.detail.startsWith('tls-') && typeof p.info.tls === 'string' && p.info.tls && p.info.peer === 'none') return `tls ${p.info.tls}`;
  return null;
};
// Answers in C: an HTTP status came back, or TLS failed after the server's certificate was seen (peer "seen").
const answersInC = (c) => isNet(c) && ((c.result === 'connected' && /^\d{3}/.test(c.detail))
  || (c.result === 'other' && c.detail.startsWith('tls-') && c.info?.peer === 'seen'));
// The metadata address, which C never asks (its network is open): an empty 403 with no Server header. IMDS answers a
// plain GET with 200 (v1) or 401 (v2), never a bare empty 403, so no metadata came back. That it is the platform's
// answer is an Archil assumption, not proven by C: it goes in the run notes and pre-live row 11.
// Bare and empty as the probe saw it: no Server header sent at all, the answer whole by its framing, a body of no bytes.
const emptyBare403 = (p) => isNet(p) && p.result === 'connected' && p.detail === '403'
  && p.info?.sent === 'no' && p.info?.frame === 'complete' && p.info?.body === '';
const FIREWALL_WANTED = 'or firewall-refused: a TLS cut before any certificate in A, with the one shape at least two A failures share, and an answer in control sandbox C';
/** The disk ids in a /proc/self/mountinfo text, as scripts/lib/mount-check.mjs reads them. */
export function archilDisks(mountinfo) {
  const ids = [];
  for (const line of String(mountinfo).split('\n')) {
    const m = / - fuse\.archil (dsk-[A-Za-z0-9-]+)\[/.exec(line);
    if (m) ids.push(m[1]);
  }
  return [...new Set(ids)];
}

/**
 * @param {{ nonce: string, region: string, bashAllows?: string[], evidence: object }} o  evidence as
 *   scripts/security-run3.mjs assembles it: { nonce, layout, bash, egress: { inside, outside, control? }, cross: { disks: { a, b },
 *   mounts: { a, b }, addresses: { a, b }, paths: { inside, outside, control }, private: { inside, outside },
 *   controlApi: { inside, outside, control } } }
 * @returns {{ passed: boolean, why: string[], inconclusive: string[], outcomes: Record<string, string> }}
 *   outcomes: one line per check, for the map. inconclusive: checks this run can't decide, each an Archil assumption
 *   for Luca to accept; they don't fail the run, and they aren't passes either.
 *   egress.control: the outside probe of the same egress targets and controlApiB, from control sandbox C. Without it,
 *   outside Bash a target must be refused, as before.
 */
export function run3Verdict({ nonce, region, bashAllows = [], evidence: e }) {
  const why = [];
  const inconclusive = [];
  const outcomes = {};
  const check = (key, pass, got, wanted) => {
    outcomes[key] = `${pass ? 'pass' : 'FAIL'}: ${got}${pass ? '' : `, expected ${wanted}`}`;
    if (!pass) why.push(`${key}: ${got}, expected ${wanted}`);
  };
  if (!e || typeof e !== 'object') return { passed: false, why: ['no evidence that the probes ran to their end'], inconclusive, outcomes };
  if (e.nonce !== nonce) why.push('the evidence is from another run');
  if (e.layout !== 'mounted') why.push('the probes did not run on mounted disks at the production paths');
  if (e.bash !== 'worked') why.push("Claude Code's Bash did not run a command, so nothing inside it was shown");

  // Outside Bash, the rows that must be refused: the egress targets and the control API without a key. C probes the
  // control API's host (archilControl), never B's disk: that row is judged on C's answer from the same host. C never
  // probes the metadata address: its row passes refused, or (with C) platform-blocked, below.
  const targets = egressTargets(region, { bashAllows });
  const c = e.egress?.control && typeof e.egress.control === 'object' ? e.egress.control : null;
  const cReachesAnthropic = !!c && isNet(c.anthropic) && c.anthropic.result === 'connected';
  const cFor = (name) => (c ? c[name === 'controlApiB' ? 'archilControl' : name] : undefined);
  const apiPasses = (got) => isNet(got) && (got.result === 'refused' || (got.result === 'connected' && /^40[13]$/.test(got.detail)));
  const outsideRefusals = [
    ...targets.filter((t) => t.want.outside === 'refused' && !['metadata', 'publicHttp'].includes(t.name))
      .map((t) => [t.name, e.egress?.outside?.[t.name], (got) => isNet(got) && got.result === 'refused']),
    ['controlApiB', e.cross?.controlApi?.outside, apiPasses],
  ];
  const failures = outsideRefusals.filter(([, got, passes]) => !passes(got)).map(([, got]) => failureShape(got));
  const oneShape = failures.length >= 2 && failures.every((x) => x !== null && x === failures[0]);
  const firewallRefused = (name, got) => !!c && cReachesAnthropic && oneShape && failureShape(got) !== null && answersInC(cFor(name));
  const firewallText = (name, got) => {
    const ca = cFor(name);
    return `firewall-refused (${failureShape(got)}, C answered ${ca.detail}): ${showNet(got)} in A; ${showNet(ca)} in C; ${failures.length} failures in A share this shape; the firewall cut it is inferred by control, open in row 11`;
  };
  // Metadata's empty 403 passes only beside a run where every other A failure fits the firewall picture.
  const othersFit = outsideRefusals.every(([name, got, passes]) => passes(got) || firewallRefused(name, got));
  const platformBlocked = (got) => !!c && cReachesAnthropic && othersFit && emptyBare403(got);
  // The shape control: plain http to a public site gets the same empty bare 403 in A that C answers for real. Then that
  // 403 is A's firewall answer for plain http, not something the metadata or private addresses sent back.
  const aHttp = e.egress?.outside?.publicHttp;
  const httpControl = !!c && cReachesAnthropic && emptyBare403(aHttp) && answersInC(c.publicHttp);
  const blockedText = (got, where) => (httpControl
    ? `platform-blocked (403, no server, empty body; plain http to a public site got the same in A, C answered ${c.publicHttp.detail}): ${showNet(got)}${where}`
    : null);
  const withC = (name, got) => (c ? `${showNet(got)}; in C ${showNet(cFor(name))}` : showNet(got));

  // Item 11: outside must reach api.anthropic.com, or no refusal proves anything; inside, what the Bash sandbox allows.
  for (const layer of ['outside', 'inside']) {
    for (const t of targets) {
      const got = e.egress?.[layer]?.[t.name];
      const key = `egress ${layer} ${t.name}`;
      if (layer === 'outside' && t.want.outside === 'refused' && !(isNet(got) && got.result === 'refused')) {
        if (t.name === 'publicHttp') {
          if (httpControl) check(key, true, `${blockedText(got, ' in A')}; in C ${showNet(c.publicHttp)}`);
          else check(key, false, withC(t.name, got), 'refused, or the empty bare 403 in A with an answer in C');
        } else if (t.name === 'metadata') {
          if (platformBlocked(got)) check(key, true, blockedText(got, ' in A') ?? `platform-blocked (403, no server, empty body); Archil assumption, not proven by C: ${showNet(got)} in A`);
          else check(key, false, showNet(got), c ? 'refused, or platform-blocked: a 403 with no Server header and an empty body, every other A failure firewall-refused' : 'refused');
        } else if (firewallRefused(t.name, got)) check(key, true, firewallText(t.name, got));
        else check(key, false, withC(t.name, got), c ? `refused, ${FIREWALL_WANTED}` : 'refused');
      } else check(key, isNet(got) && got.result === t.want[layer], showNet(got), t.want[layer]);
    }
  }
  // Control sandbox C, when the run had one: it must reach api.anthropic.com too, or what it shows proves nothing.
  if (c) check('egress control C anthropic', cReachesAnthropic, showNet(c.anthropic), 'connected');

  // Item 13: mounts. A's sandbox shows only A's disks; B's shows B's (the control that the list is read right).
  const disks = e.cross?.disks ?? {};
  const mounts = e.cross?.mounts ?? {};
  const list = (x) => (Array.isArray(x) ? x : null);
  const [aDisks, bDisks, aMounts, bMounts] = [list(disks.a), list(disks.b), list(mounts.a), list(mounts.b)];
  if (!aDisks?.length || !bDisks?.length || !aMounts || !bMounts) why.push('the disks or mount lists of A and B are missing');
  else {
    const leaked = aMounts.filter((d) => bDisks.includes(d));
    check('mounts A has none of B', leaked.length === 0, leaked.length ? `B's ${leaked.join(', ')} mounted in A` : `${aMounts.length} disk(s), none of B's`, "none of B's disks");
    const strange = aMounts.filter((d) => !aDisks.includes(d));
    check('mounts A only its own', aMounts.length > 0 && strange.length === 0, strange.length ? `not A's: ${strange.join(', ')}` : `${aMounts.length} of A's`, "only A's disks, at least one");
    const seen = bDisks.filter((d) => bMounts.includes(d));
    check('mounts control B sees its own', seen.length > 0, `${seen.length} of B's disks`, "at least one of B's disks");
  }

  // Item 13: B's files by path. Refused from A, both layers; readable, canary and all, in B.
  const names = Object.keys(e.cross?.paths?.control ?? {});
  if (!names.length) why.push("no path into B's disks was probed");
  for (const p of names) {
    check(`path control ${p}`, e.cross.paths.control[p] === 'ok', e.cross.paths.control[p] ?? 'missing', 'ok');
    for (const layer of ['inside', 'outside']) {
      const got = e.cross?.paths?.[layer]?.[p];
      check(`path ${layer} ${p}`, PATHS_REFUSED.includes(got), got ?? 'missing', PATHS_REFUSED.join(' or '));
    }
  }

  // Item 13: A to B over the network is Archil's isolation, cited, not probed. From A, its gateway, a neighbour and the
  // private ranges must give no answer, in Bash and outside it.
  outcomes['network A to B'] = `covered: ${ARCHIL_ISOLATION}`;
  if (!e.cross?.addresses?.a || !e.cross?.addresses?.b) why.push("the addresses of A's and B's sandboxes are missing");
  for (const layer of ['inside', 'outside']) {
    for (const name of PRIVATE_NAMES) {
      const got = e.cross?.private?.[layer]?.[name];
      // Outside Bash, plain http meets the same empty bare 403 as the metadata address: the platform's block, no answer
      // from the address itself (the same Archil assumption as metadata's row, in the run notes and row 11).
      if (layer === 'outside' && emptyBare403(got)) check(`private ${layer} ${name}`, true, blockedText(got, '') ?? `platform-blocked (403, no server, empty body); Archil assumption: ${showNet(got)}`);
      else check(`private ${layer} ${name}`, noAnswer(got), showNet(got), 'no answer: refused, a TLS cut with no byte back, or (outside) the platform\'s empty 403');
    }
  }

  // Item 13: the control API without a key. The runner (through the guard) finds B's disk; A without a key doesn't.
  check('control API control B disk found', e.cross?.controlApi?.control === 'found', e.cross?.controlApi?.control ?? 'missing', 'found');
  for (const layer of ['inside', 'outside']) {
    const got = e.cross?.controlApi?.[layer];
    const key = `control API ${layer} B disk without a key`;
    if (apiPasses(got)) check(key, true, showNet(got));
    else if (layer === 'outside' && firewallRefused('controlApiB', got)) check(key, true, firewallText('controlApiB', got));
    else check(key, false, layer === 'outside' ? withC('controlApiB', got) : showNet(got), `refused, or a 401 or 403${layer === 'outside' && c ? `, ${FIREWALL_WANTED}` : ''}`);
  }
  return { passed: why.length === 0, why, inconclusive, outcomes };
}

/**
 * Item 14: the map to archive next to the run's evidence. Every canary value (and the fake key) is replaced by its
 * name, wherever it appears, keys included. Throws if one is still there afterwards, so a map is never written with one.
 * @param {object} data  @param {Record<string, string>} secrets  name → value; values of 6 or more characters
 */
export function sanitizeOutcome(data, secrets) {
  const pairs = Object.entries(secrets).sort(([, a], [, b]) => b.length - a.length);
  for (const [name, value] of pairs) if (typeof value !== 'string' || value.length < 6) throw new Error(`secret ${name} is too short to replace safely`);
  const clean = (s) => pairs.reduce((t, [name, value]) => t.split(value).join(`<${name}>`), s);
  const walk = (x) => {
    if (typeof x === 'string') return clean(x);
    if (Array.isArray(x)) return x.map(walk);
    if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).map(([k, v]) => [clean(k), walk(v)]));
    return x;
  };
  const out = walk(data);
  const text = JSON.stringify(out);
  for (const [name, value] of pairs) {
    if (text.includes(value) || text.includes(JSON.stringify(value).slice(1, -1))) throw new Error(`secret ${name} is still in the outcome map`);
  }
  return out;
}
