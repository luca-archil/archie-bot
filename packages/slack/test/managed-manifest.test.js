import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildManifest, manifestDigest, canonicalJson, MANIFEST_TEMPLATE_VERSION } from '../src/managed/manifest.js';

const ROUTE = 'k3j9x0q2m7w1z5v8b4n6c2d9fa';
const base = () => ({
  persona: { name: 'Mira', description: 'Helps with grants' },
  routeHost: 'archie.example.com',
  routeId: ROUTE,
  revision: 1,
});

test('manifest: exact template for an ordinary persona', () => {
  assert.equal(MANIFEST_TEMPLATE_VERSION, 1);
  assert.deepEqual(buildManifest(base()), {
    display_information: { name: 'Mira', description: 'Helps with grants' },
    features: {
      agent_view: { agent_description: 'Helps with grants' },
      app_home: { home_tab_enabled: false, messages_tab_enabled: true, messages_tab_read_only_enabled: false },
      bot_user: { display_name: 'Mira', always_online: true },
    },
    oauth_config: { scopes: { bot: ['assistant:write', 'chat:write', 'im:history'] } },
    settings: {
      event_subscriptions: {
        request_url: `https://archie.example.com/slack/managed/events/${ROUTE}`,
        bot_events: ['app_uninstalled', 'message.im', 'tokens_revoked'],
      },
      interactivity: { is_enabled: false },
      org_deploy_enabled: false,
      socket_mode_enabled: false,
      token_rotation_enabled: false,
    },
  });
  assert.equal(JSON.stringify(buildManifest(base())), JSON.stringify(buildManifest(base())));
});

test('manifest: optional redirect must be https on the route host', () => {
  const m = buildManifest({ ...base(), redirectUrl: 'https://archie.example.com/slack/managed/callback' });
  assert.deepEqual(m.oauth_config.redirect_urls, ['https://archie.example.com/slack/managed/callback']);
  for (const url of ['http://archie.example.com/cb', 'https://evil.example.net/cb', 'https://archie.example.com:8443/cb', 'https://u:p@archie.example.com/cb', 'nope', 7]) {
    assert.throws(() => buildManifest({ ...base(), redirectUrl: url }), TypeError, String(url));
  }
});

test('manifest: digest follows name, description, route, host and revision, not key order', () => {
  const d = (o) => manifestDigest(JSON.parse(JSON.stringify(buildManifest(o))), { revision: o.revision, templateVersion: MANIFEST_TEMPLATE_VERSION });
  assert.throws(() => manifestDigest(buildManifest(base())), TypeError, 'never digested without its revision');
  const ref = d(base());
  assert.match(ref, /^[0-9a-f]{64}$/);
  assert.equal(d(base()), ref);
  const changes = [
    { ...base(), persona: { name: 'Mina', description: 'Helps with grants' } },
    { ...base(), persona: { name: 'Mira', description: 'Helps with taxes' } },
    { ...base(), routeId: 'a'.repeat(26) },
    { ...base(), routeHost: 'other.example.com' },
    { ...base(), revision: 2 },
  ];
  const all = new Set([ref, ...changes.map(d)]);
  assert.equal(all.size, 6);
  const m = buildManifest(base());
  const reordered = JSON.parse(JSON.stringify(m, (k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).reverse()) : v)));
  assert.equal(canonicalJson(reordered), canonicalJson(m));
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] }), '{"a":[2,{"c":2,"d":1}],"b":1}');
});

test('manifest: persona and top-level extras cannot change anything but name and description', () => {
  const clean = JSON.stringify(buildManifest(base()));
  const extras = {
    scopes: ['admin'], bot_events: ['message.channels'], app_id: 'A0123456789', url: 'https://evil.example.net', installer: 'U1', redirect_urls: ['https://evil.example.net/cb'],
    team_id: 'T1', request_url: 'https://evil.example.net/x', oauth_config: { scopes: { user: ['admin'] } }, settings: { socket_mode_enabled: true }, __proto__: { x: 1 },
  };
  for (const [k, v] of Object.entries(extras)) {
    assert.throws(() => buildManifest({ ...base(), persona: { ...base().persona, [k]: v } }), TypeError, `persona.${k}`);
    assert.throws(() => buildManifest({ ...base(), [k]: v }), TypeError, `top.${k}`);
  }
  assert.throws(() => buildManifest({ ...base(), persona: { ...base().persona, [Symbol('x')]: 1 } }), TypeError);
  assert.throws(() => buildManifest(null), TypeError);
  assert.throws(() => buildManifest({ ...base(), persona: 'Mira' }), TypeError);
  assert.equal(JSON.stringify(buildManifest(base())), clean);
});

test('manifest: persona is checked, host, route id and revision are validated', () => {
  assert.throws(() => buildManifest({ ...base(), persona: { name: 'Admin', description: 'x' } }), /name_reserved/);
  assert.throws(() => buildManifest({ ...base(), persona: { name: 'Mira', description: 'a<b' } }), /description_reserved/);
  for (const host of ['https://archie.example.com', 'archie.example.com:8443', 'archie.example.com/path', 'u@archie.example.com', 'Archie.Example.com', 'localhost', '', 'a..b.com', '-a.example.com', '1.2.3.4', 7]) {
    assert.throws(() => buildManifest({ ...base(), routeHost: host }), TypeError, String(host));
  }
  for (const id of ['', 'short', 'A'.repeat(26), 'a'.repeat(65), 'abc-def-ghi-jkl-mno-pqr-stu', ROUTE + '/', 5]) {
    assert.throws(() => buildManifest({ ...base(), routeId: id }), TypeError, String(id));
  }
  for (const rev of [0, -1, 1.5, '1', NaN, undefined]) assert.throws(() => buildManifest({ ...base(), revision: rev }), TypeError, String(rev));
});

test('an approved intent opens only with the artifact and icon its digests name', async () => {
  const { createHash } = await import('node:crypto');
  const { manifestArtifact, manifestDigest, openArtifact } = await import('../src/managed/manifest.js');
  const sha = (v) => createHash('sha256').update(v).digest('hex');
  const record = { revision: 2, templateVersion: 1 };
  const intent = { artifact: manifestArtifact({ a: 1 }, record), manifest_digest: manifestDigest({ a: 1 }, record), icon_digest: sha('icon') };
  assert.deepEqual(openArtifact(intent, Buffer.from('icon')), { manifest: { a: 1 }, ...record });
  assert.throws(() => openArtifact({ ...intent, artifact: manifestArtifact({ a: 2 }, record) }, Buffer.from('icon')), /not the approved/);
  assert.throws(() => openArtifact(intent, Buffer.from('other')), /icon is not/);
  assert.throws(() => openArtifact(intent), /icon is not/);
});
