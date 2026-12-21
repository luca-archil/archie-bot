import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { load } from './support.js';

const { skip, mod: { buildManifest, manifestDigest } } = await load('manifest');
const input = () => ({ persona: { name: 'Mira', description: 'Helps with grants' }, routeHost: 'bots.example.com', routeId: 'a'.repeat(32), revision: 1 });
const throws = (patch, why) => assert.throws(() => buildManifest({ ...input(), ...patch }), undefined, why);

describe('slack managed: manifest', { skip }, () => {
  test('a DM-only app: exact grant, exact events, fixed callback path', () => {
    const m = buildManifest(input());
    assert.deepEqual([...m.oauth_config.scopes.bot].sort(), ['assistant:write', 'chat:write', 'im:history']);
    assert.equal(m.oauth_config.scopes.user, undefined);
    const events = m.settings.event_subscriptions;
    assert.equal(events.request_url, `https://bots.example.com/slack/managed/events/${'a'.repeat(32)}`);
    assert.ok(events.bot_events.includes('message.im'));
    for (const e of events.bot_events) assert.ok(['message.im', 'app_uninstalled', 'tokens_revoked'].includes(e), e);
    assert.equal(m.settings.org_deploy_enabled, false);
    assert.equal(m.settings.socket_mode_enabled, false);
    assert.notEqual(m.settings.interactivity?.is_enabled, true);
    assert.equal(m.features.slash_commands, undefined);
    assert.equal(m.display_information.name, 'Mira');
    assert.equal(m.features.bot_user.display_name, 'Mira');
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
  test('the digest follows the content, and survives storage and another key order', () => {
    const d = (patch = {}) => manifestDigest(buildManifest({ ...input(), ...patch }));
    const reorder = (v) => (Array.isArray(v) ? v.map(reorder) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).reverse().map((k) => [k, reorder(v[k])])) : v);
    assert.match(d(), /^[0-9a-f]{64}$/);
    assert.notEqual(d({ revision: 2 }), d(), 'revision');
    // What is stored is JSON: the approved manifest, read back, must give the digest that was approved.
    assert.equal(manifestDigest(JSON.parse(JSON.stringify(buildManifest(input())))), d(), 'after storing and reading back');
    assert.equal(manifestDigest(reorder(JSON.parse(JSON.stringify(buildManifest(input()))))), d(), 'keys in another order');
    for (const patch of [{ persona: { name: 'Juno', description: 'Helps with grants' } }, { persona: { name: 'Mira', description: 'Other' } }, { routeId: 'b'.repeat(32) }, { routeHost: 'other.example.com' }]) assert.notEqual(d(patch), d(), JSON.stringify(patch));
  });
});
