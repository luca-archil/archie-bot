import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { load } from './support.js';

const { skip, mod: { buildManifest, manifestDigest, MANIFEST_TEMPLATE_VERSION } } = await load('manifest');
const input = () => ({ persona: { name: 'Mira', description: 'Helps with grants' }, routeHost: 'bots.example.com', routeId: 'a'.repeat(32), revision: 1 });
const throws = (patch, why) => assert.throws(() => buildManifest({ ...input(), ...patch }), undefined, why);

describe('slack managed: manifest', { skip }, () => {
  test('the whole payload, and nothing else: a DM-only agent with the exact grant, events and tabs', () => {
    assert.deepEqual(JSON.parse(JSON.stringify(buildManifest(input()))), {
      display_information: { name: 'Mira', description: 'Helps with grants' },
      features: {
        agent_view: { agent_description: 'Helps with grants' },
        app_home: { home_tab_enabled: false, messages_tab_enabled: true, messages_tab_read_only_enabled: false },
        bot_user: { display_name: 'Mira', always_online: true },
      },
      oauth_config: { scopes: { bot: ['assistant:write', 'chat:write', 'im:history'] } }, // no user scopes, no redirect unless asked
      settings: {
        event_subscriptions: {
          request_url: `https://bots.example.com/slack/managed/events/${'a'.repeat(32)}`,
          bot_events: ['app_uninstalled', 'message.im', 'tokens_revoked'], // the two lifecycle events are what offboarding rests on
        },
        interactivity: { is_enabled: false },
        org_deploy_enabled: false,
        socket_mode_enabled: false,
        token_rotation_enabled: false,
      },
    });
  });
  test('the persona cannot smuggle in scopes, events, URLs or ids', () => {
    const clean = JSON.stringify(buildManifest(input()));
    const hostile = { scopes: ['admin'], oauth_config: { scopes: { bot: ['admin'] } }, app_id: 'A1', redirect_urls: ['https://evil.example'], installer: 'U1', team_id: 'T1', bot_events: ['message.channels'] };
    for (const [key, value] of Object.entries(hostile)) {
      for (const patch of [{ [key]: value }, { persona: { ...input().persona, [key]: value } }]) {
        let out;
        try { out = JSON.stringify(buildManifest({ ...input(), ...patch })); } catch { continue; } // refusing is fine
        assert.equal(out, clean, `${key} changed the manifest`);
      }
    }
  });
  test('a persona that fails the name check builds nothing', () => {
    throws({ persona: { name: 'Admin', description: 'x' } });
    throws({ persona: { name: 'Mi​ra', description: 'x' } });
  });
  test('the host is a plain lowercase name, the route id opaque', () => {
    for (const routeHost of ['https://bots.example.com', 'bots.example.com:8443', 'bots.example.com/x', 'u@bots.example.com', 'Bots.example.com', 'bots.example.com?x', 'bots.example.com#x', 'bots.example.com\n', '', 'bots..example.com']) throws({ routeHost }, JSON.stringify(routeHost));
    for (const routeId of ['', 'a'.repeat(25), 'a'.repeat(65), `${'a'.repeat(30)}/..`, 'A'.repeat(32), `${'a'.repeat(32)}\n`]) throws({ routeId }, JSON.stringify(routeId));
    for (const revision of [0, -1, 1.5, '1', undefined]) throws({ revision }, String(revision));
  });
  // What gets approved and stored: the Slack payload as JSON, with the revision and template version recorded beside it
  // (Slack's manifest has no field for them). manifestDigest(manifest, { revision, templateVersion }) recomputes it.
  test('the digest is recomputed from what is stored, and follows content, revision and template', () => {
    const d = (patch = {}, record = {}) => {
      const made = { ...input(), ...patch };
      const stored = JSON.parse(JSON.stringify(buildManifest(made)));
      return manifestDigest(stored, { revision: made.revision, templateVersion: MANIFEST_TEMPLATE_VERSION, ...record });
    };
    const reorder = (v) => (Array.isArray(v) ? v.map(reorder) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).reverse().map((k) => [k, reorder(v[k])])) : v);
    assert.match(d(), /^[0-9a-f]{64}$/);
    assert.equal(manifestDigest(reorder(JSON.parse(JSON.stringify(buildManifest(input())))), { revision: 1, templateVersion: MANIFEST_TEMPLATE_VERSION }), d(), 'keys in another order');
    assert.equal(manifestDigest(buildManifest(input()), { revision: 1, templateVersion: MANIFEST_TEMPLATE_VERSION }), d(), 'as built and as read back');
    assert.notEqual(d({ revision: 2 }), d(), 'revision');
    assert.notEqual(d({}, { templateVersion: MANIFEST_TEMPLATE_VERSION + 1 }), d(), 'template version');
    for (const patch of [{ persona: { name: 'Juno', description: 'Helps with grants' } }, { persona: { name: 'Mira', description: 'Other' } }, { routeId: 'b'.repeat(32) }, { routeHost: 'other.example.com' }]) assert.notEqual(d(patch), d(), JSON.stringify(patch));
  });
});
