import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changes, clean, describe, find, forGood, missing, names, needs, permissionsIn, reads, requestOf } from '../src/actions/index.js';
import * as discord from '../src/actions/discord.js';
import * as slack from '../src/actions/slack.js';
import DISCORD from '../src/actions/discord-fields.js';
import SLACK from '../src/actions/slack-fields.js';

const A = '111111111111111111';
const B = '222222222222222222';
const C = '333333333333333333';
const problem = (...a) => requestOf(...a).problem;
/** Every sentence a call can have: with access, it hangs on what is given. */
const sentences = (table, id) => { const says = table.CHANGES[id]?.says ?? ''; return typeof says === 'function' ? ['read', 'owner', 'x'].map((access_level) => says({ access_level })) : [says]; };
/** Something right for a field, from its type. */
const some = (k, is) => (k === 'emoji_name' ? '👍' : k === 'code' ? 'abcDEF' : /_id$/.test(k) && !/string/.test(is) ? A : is.startsWith('id') ? A : is.startsWith('[') ? [] : /^(\{|object)/.test(is) ? {} : is.startsWith('integer') ? 1 : is.startsWith('boolean') ? true : is === 'array' ? ['a'] : 'words');
const least = (service, id) => {
  const call = (service === 'discord' ? DISCORD : SLACK)[id];
  const all = { ...Object.fromEntries([...(call.path ?? '').matchAll(/\{(\w+)\}/g)].map((m) => [m[1], 'id'])), ...call.query, ...call.body };
  const table = service === 'discord' ? discord : slack;
  const says = sentences(table, id).join(' ').replace(/\[[^\]]*\]/g, '');
  return Object.fromEntries(Object.entries(all).filter(([k]) => !k.endsWith('?') || says.includes(`{${k.slice(0, -1)}}`)).map(([k, is]) => [k.replace('?', ''), some(k.replace('?', ''), is)]));
};

test('every call is read or changed, never both, and nothing left out is there', () => {
  assert.deepEqual(Object.keys(discord.CHANGES).filter((id) => !DISCORD[id]), []);
  assert.deepEqual(Object.keys(DISCORD).filter((id) => (DISCORD[id].method === 'GET') === Boolean(discord.CHANGES[id])), []);
  assert.deepEqual([...Object.keys(slack.CHANGES), ...slack.READS].filter((id) => !SLACK[id]), []);
  assert.deepEqual(Object.keys(SLACK).filter((id) => Boolean(slack.CHANGES[id]) === slack.READS.includes(id)), []);
  for (const id of Object.keys(DISCORD)) {
    assert.ok(!(id in discord.LEFT_OUT), id);
    assert.ok(!Object.keys(discord.LEFT_OUT_PATHS).some((p) => DISCORD[id].path.startsWith(p)), id);
    assert.ok(!/token/i.test(DISCORD[id].path), id);
  }
  for (const id of Object.keys(SLACK)) assert.ok(!Object.keys(slack.LEFT_OUT).some((p) => id.startsWith(p)), id);
});

test('each one can be asked for, and its card says every thing that has to be said', () => {
  for (const service of ['discord', 'slack']) for (const id of names(service)) {
    const args = least(service, id);
    const { problem: wrong, request } = requestOf(service, id, args);
    assert.equal(wrong, undefined, `${id}: ${wrong}`);
    assert.ok(!/[{}]/.test(request.path), id);
    const card = describe(service, id, args);
    assert.ok(!/[{}[\]]|undefined/.test(card.says), card.says);
    assert.equal(changes(service, id), !reads(service, id));
  }
});

test('a sentence only has fields that the call takes', () => {
  for (const [table, all] of [[discord, DISCORD], [slack, SLACK]]) for (const id of Object.keys(table.CHANGES)) for (const says of sentences(table, id)) {
    const has = [...(all[id].path ?? '').matchAll(/\{(\w+)\}/g)].map((m) => m[1]).concat(Object.keys({ ...all[id].query, ...all[id].body }).map((k) => k.replace('?', '')));
    for (const [, k] of says.matchAll(/\{(\w+)\}/g)) assert.ok(has.includes(k), `${id}: ${k}`);
  }
});

test('what goes away is marked so', () => {
  const back = [['discord', discord], ['slack', slack]].flatMap(([s, t]) => Object.keys(t.CHANGES).filter((id) => !forGood(s, id)));
  // These take away something small that the same bot can put back.
  assert.deepEqual(back.filter((id) => /delete|remove|kick|ban_|prune|leave|revoke|disconnect/i.test(id)).sort(), ['bulk_remove_invite_target_users', 'calls.participants.remove', 'canvases.access.delete',
    'delete_guild_member_role', 'delete_my_message_reaction', 'delete_pin', 'delete_thread_member', 'leave_thread', 'pins.remove', 'reactions.remove', 'remove_invite_target_user',
    'slackLists.access.delete', 'slackbot.skillSets.items.remove', 'slackbot.skillSets.library.remove', 'slackbot.skills.library.remove', 'unban_user_from_guild', 'workflows.featured.remove', 'workflows.triggers.permissions.remove']);
  for (const id of ['ban_user_from_guild', 'bulk_ban_users_from_guild', 'delete_guild_member', 'delete_message', 'delete_channel', 'delete_guild_role', 'prune_guild', 'leave_guild']) assert.equal(forGood('discord', id), true, id);
});

test('giving a role and pinning, as they are sent', () => {
  assert.deepEqual(requestOf('discord', 'add_guild_member_role', { guild_id: A, user_id: B, role_id: C }).request, { method: 'PUT', path: `/guilds/${A}/members/${B}/roles/${C}`, query: [] });
  assert.deepEqual(requestOf('discord', 'create_pin', { channel_id: A, message_id: B }).request, { method: 'PUT', path: `/channels/${A}/messages/pins/${B}`, query: [] });
  assert.deepEqual(requestOf('slack', 'pins.add', { channel: 'C1', timestamp: '1.2' }).request, { method: 'POST', path: '/pins.add', query: [], body: [['channel', 'C1'], ['timestamp', '1.2']] });
  assert.deepEqual(requestOf('slack', 'canvases.edit', { canvas_id: 'F1', changes: [{ operation: 'insert_at_end' }] }).request.body[1], ['changes', '[{"operation":"insert_at_end"}]']);
  assert.deepEqual(requestOf('discord', 'bulk_update_guild_roles', { guild_id: A, list: [{ id: B, position: 2 }] }).request.body, [{ id: B, position: 2 }]);
  assert.deepEqual(requestOf('discord', 'list_messages', { channel_id: A, limit: 5 }).request.query, [['limit', '5']]);
});

test('nothing but an id, a code or an emoji gets into an address', () => {
  for (const bad of ['..', '../..', `${A}/messages`, `${A}?x=1`, `${A}#`, '@me', '', ' ', '%2e%2e', 5, null, [A], { a: A }]) {
    assert.match(problem('discord', 'get_channel', { channel_id: bad }), /"channel_id" isn't right/, String(bad));
    assert.match(problem('discord', 'delete_webhook', { webhook_id: bad }), /isn't right/);
  }
  for (const bad of ['..', '.', 'a/b', '../x', 'abc', '👍/@me', '👍/..', '👍?x', '👍 ', 'a:1']) assert.match(problem('discord', 'add_my_message_reaction', { channel_id: A, message_id: B, emoji_name: bad }), /isn't right/, bad);
  assert.match(problem('discord', 'add_my_message_reaction', { channel_id: A, message_id: B, emoji_name: '\ud83d' }), /broken characters/);
  assert.match(problem('slack', 'chat.postMessage', { channel: 'C1', text: 'a\ud83d' }), /broken characters/);
  for (const good of ['👍', '1️⃣', '❤️', `party:${A}`]) assert.equal(requestOf('discord', 'add_my_message_reaction', { channel_id: A, message_id: B, emoji_name: good }).request.path, `/channels/${A}/messages/${B}/reactions/${encodeURIComponent(good)}/@me`);
  for (const bad of ['..', '.', 'a/b', 'a?b', 'a%2fb', '']) assert.match(problem('discord', 'invite_resolve', { code: bad }), /isn't right/, bad);
});

test('what is not in the list is refused, and says why', () => {
  for (const id of ['constructor', '__proto__', 'toString', '', null, undefined, 7, {}, 'create_guild', '/channels/1']) { assert.ok(problem('discord', id, {}), String(id)); assert.ok(problem('slack', id, {}), String(id)); }
  assert.match(problem('discord', 'update_my_user', {}), /archie keeps its name and picture/);
  assert.match(problem('slack', 'apps.manifest.update', {}), /the app itself/);
  assert.match(problem('slack', 'admin.users.remove', {}), /no such action/);
  assert.match(problem('discord', 'create_pin', { channel_id: A, message_id: B, reason: 'x' }), /There is no "reason" here/);
  assert.match(problem('discord', 'create_pin', { channel_id: A }), /"message_id" is missing/);
  assert.match(problem('slack', 'pins.add', { channel: 'C1' }), /"timestamp" is missing/); // Slack calls it optional; the card can't do without
  assert.match(problem('slack', 'pins.add', { channel: 'C1', timestamp: '1.2', token: 'x' }), /There is no "token"/);
  for (const args of [null, undefined, [], 'x']) assert.match(problem('discord', 'create_pin', args), /fields/);
});

test('no buttons, no borrowed names, no files, however deep', () => {
  assert.match(problem('discord', 'create_message', { channel_id: A, components: [] }), /buttons/);
  assert.match(problem('discord', 'create_thread', { channel_id: A, name: 'x', message: { content: 'x', components: [{ custom_id: 'allow' }] } }), /"components" can't be used/);
  assert.match(problem('slack', 'chat.postMessage', { channel: 'C1', text: 'x', blocks: '[]' }), /buttons/);
  assert.match(problem('slack', 'chat.postMessage', { channel: 'C1', text: 'x', username: 'Luca' }), /never under a name it picks/);
  assert.match(problem('slack', 'conversations.requestSharedInvite.approve', { invite_id: 'I1', message: { blocks: [] } }), /"blocks" can't be used/);
  assert.match(problem('slack', 'conversations.requestSharedInvite.approve', { invite_id: 'I1', message: '{"blocks":[]}' }), /isn't right/);
  assert.match(problem('slack', 'canvases.edit', { canvas_id: 'F1', changes: '[{"blocks":[]}]' }), /"blocks" can't be used/);
  assert.match(problem('discord', 'update_guild_role', { guild_id: A, role_id: B, icon: 'data:' }), /picture/);
  assert.equal(problem('discord', 'create_message', { channel_id: A, embeds: [{ image: { url: 'https://example.org/a.png' } }] }), undefined);
});

test('a message notifies nobody unless it was asked for, and the card says who', () => {
  const m = { channel_id: A, content: 'hi @everyone' };
  assert.deepEqual(requestOf('discord', 'create_message', m).request.body, { content: 'hi @everyone', allowed_mentions: { parse: [] } });
  assert.deepEqual(describe('discord', 'create_message', m).notes, ['It notifies nobody by name.']);
  const loud = { ...m, allowed_mentions: { parse: ['everyone'], users: [B] } };
  assert.deepEqual(requestOf('discord', 'create_message', loud).request.body.allowed_mentions, loud.allowed_mentions);
  assert.deepEqual(describe('discord', 'create_message', loud).notes, ['It can notify everybody (@everyone and @here), people it names.']);
  assert.deepEqual(requestOf('discord', 'create_message', { ...m, allowed_mentions: null }).request.body.allowed_mentions, { parse: [] });
  assert.deepEqual(requestOf('discord', 'create_thread', { channel_id: A, name: 'x', message: { content: '@here' } }).request.body.message, { content: '@here', allowed_mentions: { parse: [] } });
  assert.deepEqual(describe('slack', 'chat.postMessage', { channel: 'C1', text: 'hi <!channel>' }).notes, ['It can notify everybody in the channel.']);
  const notes = (more, id = 'chat.postMessage') => describe('slack', id, { channel: 'C1', text: 'hi', ...more }, (f, v) => ({ U1: 'Sam', C1: 'general' })[v] ?? null).notes;
  assert.deepEqual(notes({}), []);
  assert.deepEqual(notes({ text: 'hi <@U1> and <@W2|w>' }), ["It can notify `Sam`, `W2` (its name wasn't found)."]);
  assert.deepEqual(notes({ text: 'hi <@U1>' }, 'chat.meMessage'), ['It can notify `Sam`.']);
  assert.deepEqual(notes({ thread_ts: '1.2', reply_broadcast: true }), ['Everybody in the channel sees it too, not only those in the thread.']);
  for (const more of [{ link_names: true }, { parse: 'full' }]) assert.deepEqual(notes(more), ['It can notify anybody, and any group, whose name stands in it after an @.']);
  assert.deepEqual(describe('slack', 'canvases.edit', { canvas_id: 'F1', changes: [{ document_content: { markdown: '![](@U1)' } }] }).notes, ['It can notify `U1`.']);
  for (const [id, more] of [['chat.postMessage', {}], ['chat.update', { ts: '1.2' }], ['chat.postEphemeral', { user: 'U1' }], ['chat.scheduleMessage', { post_at: 1 }]]) {
    const args = { channel: 'C1', text: 'hi', ...more };
    for (const odd of [{ link_names: 1 }, { link_names: '1' }, { link_names: 'true' }, { parse: null }, { parse: 'Full' }, { parse: true }]) assert.match(problem('slack', id, { ...args, ...odd }), /isn't right/, `${id} ${JSON.stringify(odd)}`);
    for (const loud of [{ link_names: true }, { parse: 'full' }]) {
      assert.equal(problem('slack', id, { ...args, ...loud }), undefined);
      assert.match(describe('slack', id, { ...args, ...loud }).notes.join(), /anybody, and any group/);
    }
  }
  for (const [id, more] of [['chat.postMessage', {}], ['chat.update', { ts: '1.2' }], ['chat.scheduleMessage', { post_at: 1 }]]) assert.match(problem('slack', id, { channel: 'C1', text: 'hi', ...more, reply_broadcast: 1 }), /isn't right/);
  assert.doesNotMatch(JSON.stringify(SLACK), /"any"/, 'every field in Slack has a type');
  assert.deepEqual(requestOf('slack', 'chat.postMessage', { channel: 'C1', text: 'hi' }).request.body, [['parse', 'none'], ['link_names', 'false'], ['reply_broadcast', 'false'], ['channel', 'C1'], ['text', 'hi']]);
});

test('a card says it in words, with names that were looked up, and a name is never read as part of the sentence', () => {
  const named = (field, v) => ({ role_id: 'Moderator', user_id: 'Sam', guild_id: 'Book Club' })[field] ?? (v === C ? null : undefined);
  assert.deepEqual(describe('discord', 'add_guild_member_role', { guild_id: A, user_id: B, role_id: C }, named), { says: 'Give the role `Moderator` to `Sam` in the server `Book Club`.', notes: [], forGood: false });
  assert.equal(describe('discord', 'create_pin', { channel_id: C, message_id: B }, (f, v) => (v === C ? null : undefined)).says, `Pin the message \`${B}\` in \`${C}\` (its name wasn't found).`);
  assert.equal(describe('discord', 'delete_channel', { channel_id: A }, () => 'x` nothing {channel_id} [y] `').says, "Delete the channel `x' nothing {channel_id} [y] '` with everything in it.");
  assert.equal(describe('discord', 'ban_user_from_guild', { guild_id: A, user_id: B, delete_message_seconds: 60 }).says, `Ban \`${B}\` from the server \`${A}\` and delete their messages of the last \`60\` seconds.`);
  assert.match(describe('discord', 'update_guild_member', { guild_id: A, user_id: B, roles: [] }).says, /their roles to only the ones below \(nobody or nothing\)/);
  assert.match(describe('slack', 'usergroups.users.update', { usergroup: 'S1', users: ['1', '2', '3', '4', '5', '6', '7'] }).says, /`5` and 2 more/);
});

test('a value and a name are shown letter by letter: no new line, no turning around, no formatting', () => {
  const odd = 'a\n**Allow**\u202e<@U1> `x` \u2028b\\n\u200b';
  const shown = "`a\\n**Allow**\\u{202e}‹@U1› 'x' \\u{2028}b\\\\n\\u{200b}`";
  assert.equal(describe('slack', 'conversations.create', { name: odd }).says, `Make a channel named ${shown}.`);
  assert.equal(describe('discord', 'delete_channel', { channel_id: A }, () => odd).says, `Delete the channel ${shown} with everything in it.`);
  assert.equal(describe('slack', 'conversations.create', { name: ' ' }).says, 'Make a channel named an empty text.');
  assert.match(describe('slack', 'conversations.create', { name: '\u3164' }).says, /\\u\{3164\}/);
});

test('some fields make a change one that is for good, and the card says what they do', () => {
  const event = { guild_id: A, guild_scheduled_event_id: B };
  assert.equal(forGood('discord', 'update_guild_scheduled_event', { ...event, name: 'x' }), false);
  for (const [status, words] of [[2, 'start it now'], [3, 'end it'], [4, 'cancel it'], ['4', 'cancel it']]) {
    const card = describe('discord', 'update_guild_scheduled_event', { ...event, status });
    assert.ok(card.forGood && card.says.endsWith(`: ${words}.`), card.says);
  }
  assert.equal(describe('discord', 'update_guild_scheduled_event_exception', { ...event, exception_id: C, is_canceled: true }).forGood, true);
  assert.equal(describe('discord', 'update_channel', { channel_id: A, permission_overwrites: [] }).forGood, true);
  assert.equal(describe('discord', 'update_channel', { channel_id: A, name: 'x' }).forGood, false);
  for (const [id, field] of [['canvases.access.set', 'canvas_id'], ['slackLists.access.set', 'list_id']]) {
    assert.equal(describe('slack', id, { [field]: 'F1', access_level: 'write', user_ids: ['U1'] }).forGood, false);
    const owner = describe('slack', id, { [field]: 'F1', access_level: 'owner', user_ids: ['U1'] });
    assert.match(owner.says, /^Give the (canvas|list) `F1` away: its owner becomes `U1`\. Only the new owner can give it back\.$/);
    assert.equal(owner.forGood, true);
    assert.equal(describe('slack', id, { [field]: 'F1', access_level: 'Owner', user_ids: ['U1'] }).forGood, true);
  }
});

test('permissions are in words on the card, also inside something else', () => {
  assert.deepEqual(permissionsIn('8'), ['Administrator']);
  assert.deepEqual(permissionsIn(String((1n << 60n) | 4n)), ['Ban Members', "one that archie doesn't know"]);
  assert.deepEqual(describe('discord', 'create_guild_role', { guild_id: A, name: 'x', permissions: 8 }).notes, ['Permissions: Administrator.']);
  assert.deepEqual(describe('discord', 'create_guild_channel', { guild_id: A, name: 'x', permission_overwrites: [{ id: B, allow: '1024', deny: '0' }] }).notes, ['Allowed: View Channels.', 'Not allowed: none.']);
});

test('a missing permission is named', () => {
  const role = [{ guild_id: A, user_id: B, role_id: C }, { code: 50013 }];
  assert.match(missing('discord', 'add_guild_member_role', ...role), /may be missing .* Give its role Manage Roles .* above the role or person/);
  assert.match(missing('discord', 'add_guild_member_role', ...role, 0n), /is missing .* Manage Roles/);
  assert.match(missing('discord', 'add_guild_member_role', ...role, 1n << 28n), /isn't allowed to do that\. Its own role has to stand above/);
  assert.match(missing('discord', 'add_guild_member_role', ...role, 8n), /Its own role has to stand above/);
  assert.equal(missing('discord', 'create_pin', {}, { code: 10008 }), null);
  assert.match(missing('slack', 'pins.add', {}, { error: 'missing_scope', needed: 'pins:write' }), /Add pins:write .* install the app again/);
  assert.match(missing('slack', 'pins.add', {}, { error: 'missing_scope', needed: '<b>do this</b>' }), /Add pins:write/);
  assert.match(missing('slack', 'pins.add', {}, { error: 'not_in_channel' }), /\/invite/);
  assert.equal(missing('slack', 'pins.add', {}, { error: 'already_pinned' }), null);
  assert.deepEqual(needs('discord', 'update_guild_member', { nick: 'x', roles: [] }), ['MANAGE_NICKNAMES', 'MANAGE_ROLES']);
  assert.deepEqual(needs('discord', 'update_channel', { archived: true }), ['MANAGE_THREADS']);
  for (const id of names('discord')) for (const n of needs('discord', id, least('discord', id))) assert.ok(discord.PERMISSIONS[n], `${id}: ${n}`);
  for (const id of Object.keys(discord.READ_NEEDS)) assert.ok(reads('discord', id), id);
});

test('an action is found by the words people use', () => {
  const first = (service, words, n = 3) => find(service, words).slice(0, n).map((f) => f.action);
  for (const [words, id] of [['pin a message', 'create_pin'], ['give a role to a member', 'add_guild_member_role'], ['kick somebody', 'delete_guild_member'], ['ban', 'ban_user_from_guild'], ['delete a message', 'delete_message'], ['make a channel', 'create_guild_channel'], ['timeout', 'update_guild_member'], ['server roles', 'list_guild_roles']]) assert.ok(find('discord', words).some((f) => f.action === id), `${words}: ${first('discord', words, 8)}`);
  for (const [words, id] of [['pin', 'pins.add'], ['channel topic', 'conversations.setTopic'], ['bookmark', 'bookmarks.add'], ['remove from channel', 'conversations.kick']]) assert.ok(find('slack', words).some((f) => f.action === id), `${words}: ${first('slack', words, 8)}`);
  assert.deepEqual(find('discord', 'pin a message').find((f) => f.action === 'create_pin'), { action: 'create_pin', does: 'Pin the message {message_id} in {channel_id}', changes: true, forGood: false, fields: { channel_id: 'id', message_id: 'id' }, needs: ['Pin Messages'] });
  assert.deepEqual(find('discord', 'zzzz'), []);
  assert.ok(Math.max(...['message', 'channel', 'server', 'role event thread'].map((w) => JSON.stringify(find('discord', w)).length)) < 20_000);
});

test('no secret in an answer reaches the bot', () => {
  const token = 'made-up-token-for-this-test';
  const out = clean({ id: A, token: 'abc', url: `https://discord.com/api/webhooks/${A}/s3cr3t-part`, note: `x ${token} y`, list: [{ webhook_token: 'q', name: 'n' }, { key: 'token', new_value: 'zzz' }], text: 'see https://hooks.slack.com/services/T1/B2/xyz now' }, [token]);
  assert.deepEqual(out, { id: A, url: '(a secret address, left out)', note: 'x (left out) y', list: [{ name: 'n' }, { key: 'token' }], text: 'see (a secret address, left out) now' });
});

test('servers are found under the word people use for them, one or many', () => {
  for (const words of ['list my server', 'list my servers']) assert.ok(find('discord', words).some((x) => x.action === 'list_my_guilds'), words);
});
