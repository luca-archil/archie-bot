// The Surface contract, as tests. Every chat platform plugs in behind `Surface` (packages/core/src/interfaces.js); this
// suite is what any implementation must pass. It knows nothing of Slack or Discord: an adapter (see README.md) says how
// to send a signed event into a surface and how to look at what the surface posted.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { assertImplements, SURFACE_METHODS, NotFromSurface, ACTION_MAX, botIdentity } from '@archie/core';

const BUTTONS = [{ action: 'x:ok', label: 'Yes', style: 'primary' }, { action: 'x:no', label: 'No', style: 'danger' }];
const long = (n) => Array.from({ length: n }, (_, i) => `line ${i} of a long text`).join('\n');
const KINDS = ['message', 'command', 'press'];
/** A check that needs something the contract leaves optional: a visible skip, never a pass. */
/** The pieces, in order, are the text: only white space where it was cut may be missing. */
function rebuilds(text, pieces) {
  let rest = text;
  for (const p of pieces) { const at = rest.indexOf(p); if (at < 0 || rest.slice(0, at).trim() !== '') return false; rest = rest.slice(at + p.length); }
  return rest.trim() === '';
}
const needs = (t, ok, why) => { if (!ok) t.skip(why); return !ok; };

export function contract(label, make) {
  describe(`surface contract: ${label}`, () => {
    let h; let s; let user; let seq = 0;
    const word = () => `w${Date.now().toString(36)}${++seq}`;
    /** A conversation to answer in: someone talks to the bot in a room, and the Incoming is what the core would hold. */
    const kinds = () => (h.can?.mention ? ['dm', 'mention', 'command'] : ['dm', 'command']); // one default: rooms are optional
    const conversation = async (what = h.can?.mention ? 'mention' : 'dm') => (await h.hear(what, { user, text: `hello ${word()}` })).incoming;
    const room = () => ({ ...h.room });

    before(async () => { h = await make(); s = h.surface; user = h.user(); h.allow(user); });
    after(async () => { await h?.stop(); });

    describe('shape', () => {
      test('it has every method of the contract, a name and its paths', () => {
        assertImplements('Surface', s, SURFACE_METHODS);
        assert.equal(typeof s.name, 'string');
        assert.ok(s.name.length > 0);
        assert.ok(Array.isArray(s.paths) && s.paths.every((p) => typeof p === 'string' && p.startsWith('/')));
      });

      test('optional methods are functions when present', () => {
        for (const m of ['defer', 'finish', 'listen', 'working', 'react', 'chatUrl']) assert.ok(s[m] === undefined || typeof s[m] === 'function', m);
        assert.ok(s.whispersByDm === undefined || typeof s.whispersByDm === 'boolean');
        assert.equal(Boolean(s.opens), Boolean(s.open), 'opens and open go together: a form (apps/gateway/src/forms)');
        assert.equal(Boolean(s.defer), Boolean(s.finish), 'defer and finish go together: finish() is how a deferred answer is given');
      });

      test('parts() cuts a long text into at least one piece, loses nothing and keeps each piece sendable', async () => {
        assert.ok(s.parts('').length >= 1);
        assert.deepEqual(s.parts('short'), ['short']);
        const text = long(1200);
        const pieces = s.parts(text);
        assert.ok(pieces.length > 1);
        assert.ok(pieces.every((p) => typeof p === 'string' && p.length > 0));
        assert.ok(rebuilds(text, pieces), 'in order, nothing lost or changed: only white space at a cut may go');
        const at = await conversation();
        for (const p of pieces) await s.reply(at, p); // each is of a size the service takes
      });
    });

    describe('receive: who may speak to us', () => {
      test('a request that is not from the service throws NotFromSurface, whatever is wrong with it', async (t) => {
        if (needs(t, h.can?.forged, 'no signed web requests')) return;
        for (const [why, r] of Object.entries(h.forged())) {
          await assert.rejects(h.receive(r), (e) => e instanceof NotFromSurface, why);
        }
      });

      test('a forged request is never turned into an Incoming, also when its body would be understood', async (t) => {
        if (needs(t, h.can?.forged, 'no signed web requests')) return;
        const { request } = await h.hear('command', { user, text: 'list' });
        const forged = Object.values(h.forged());
        assert.ok(forged.length >= 1);
        let delivered = 0;
        for (const r of forged) { try { if (await h.receive(r)) delivered++; } catch { /* the right way out */ } }
        assert.equal(delivered, 0);
        assert.ok(request === null || request.body, 'the genuine command was signed');
      });

      test('the service\'s own check is answered with a body that has no kind', async (t) => {
        if (needs(t, h.can?.handshake, 'the service does no check of its own')) return;
        const { handshake } = h;
        const r = await h.receive(handshake.request());
        assert.ok(r && !('kind' in r), 'not an Incoming');
        assert.ok(handshake.check(r));
        assert.doesNotThrow(() => JSON.stringify(r));
      });
    });

    describe('receive: events become the core\'s Incoming', () => {
      const common = (m, kind) => {
        assert.equal(m.kind, kind);
        assert.equal(m.surface, s.name, 'surface is the surface\'s own name');
        assert.equal(typeof m.workspaceId, 'string');
        assert.equal(m.externalUserId, user);
        assert.ok(typeof m.dedupeKey === 'string' && m.dedupeKey.length > 0);
        assert.ok(KINDS.includes(m.kind));
      };

      test('a direct message: private, in its own thread, with the place to react', async () => {
        const text = `dm ${word()}`;
        const { incoming: m } = await h.hear('dm', { user, text });
        common(m, 'message');
        assert.equal(m.text, text);
        assert.equal(m.private, true);
        assert.ok(m.channelId && m.threadId, 'channel and thread');
        assert.ok(m.react?.channelId && m.react?.messageId, 'react: where this very message is');
        assert.equal(m.action, undefined);
      });

      test('a mention in a room: not private, text without the mention, a thread to answer in', async (t) => {
        if (needs(t, h.can?.mention, 'no rooms')) return;
        const text = `ping ${word()}`;
        const { incoming: m } = await h.hear('mention', { user, text });
        common(m, 'message');
        assert.equal(m.text, text, 'the mention of the bot is not part of what the person said');
        assert.equal(m.private, false);
        assert.ok(m.channelId && m.threadId);
        assert.ok(m.react?.channelId && m.react?.messageId);
      });

      test('a command: its text, who, and nothing a message has', async () => {
        const { incoming: m } = await h.hear('command', { user, text: `list ${word()}` });
        common(m, 'command');
        assert.match(m.text, /^list /);
        assert.equal(m.action, undefined);
        assert.equal(m.react, undefined, 'react is for messages only');
      });

      test('a message in a thread that exists stays in that thread, in the same channel as the room', async (t) => {
        if (needs(t, h.hearInThread, 'no threads')) return;
        const { incoming: m, expected } = await h.hearInThread({ user, text: `in a thread ${word()}` });
        assert.equal(m.channelId, expected.channelId, 'the room, as the fixture made it');
        assert.equal(m.threadId, expected.threadId, 'the thread, as the fixture made it');
        assert.notEqual(m.threadId, m.react.messageId, 'the thread is the one it is in, not the message itself');
        const ref = await s.reply(m, `answer ${word()}`);
        assert.ok(h.inConversation(ref, m));
      });

      test('what a person typed arrives as typed: &, < and > come back as themselves', async () => {
        const text = `a < b & c > d "q" *x* ${word()}`;
        for (const what of kinds().filter((k) => k !== 'command')) assert.equal((await h.hear(what, { user, text })).incoming.text, text, what);
        const ref = await s.reply(await conversation(), text);
        assert.equal(h.seen(ref).text, text, 'and goes out as typed');
      });

      test('the same event delivered twice has the same dedupeKey; two events have different ones', async () => {
        for (const what of kinds()) {
          const first = await h.hear(what, { user, text: `again ${word()}` });
          const again = await first.again();
          assert.equal(again.dedupeKey, first.incoming.dedupeKey, what);
          const other = await h.hear(what, { user, text: `another ${word()}` });
          assert.notEqual(other.incoming.dedupeKey, first.incoming.dedupeKey, what);
        }
      });

      test('two events with the same words have different dedupeKeys; a press replayed has the same, another click of the button another', async () => {
        const text = `same words ${word()}`;
        for (const what of kinds()) {
          const a = await h.hear(what, { user, text });
          const b = await h.hear(what, { user, text });
          assert.notEqual(a.incoming.dedupeKey, b.incoming.dedupeKey, what);
        }
        const card = await s.card(room(), 'Do it?', BUTTONS);
        const first = await h.press(user, 'x:ok', card);
        const second = await h.press(user, 'x:ok', card);
        assert.notEqual(first.dedupeKey, second.dedupeKey, 'a second click is a second press');
        assert.deepEqual(JSON.parse(JSON.stringify(first)), first);
        assert.equal((await h.pressAgain(first)).dedupeKey, first.dedupeKey, 'the same delivery twice is one press');
      });

      test('an Incoming holds data only: it survives JSON, so it can be queued', async () => {
        for (const what of kinds()) {
          const { incoming } = await h.hear(what, { user, text: `json ${word()}` });
          assert.deepEqual(JSON.parse(JSON.stringify(incoming)), incoming, what);
        }
      });

      test('things that are not a person speaking to us are ignored', async () => {
        const card = await s.card(room(), 'a card to press', BUTTONS);
        for (const [why, run] of Object.entries(h.ignored)) assert.equal(await run(card), true, why);
      });
    });

    describe('presses of a button', () => {
      test('the Incoming names the card as card() returned it, the button and the person', async () => {
        const card = await s.card(room(), 'Do it?', BUTTONS);
        const m = await h.press(user, 'x:ok', card);
        assert.equal(m.kind, 'press');
        assert.equal(m.surface, s.name);
        assert.equal(m.externalUserId, user);
        assert.equal(m.action, 'x:ok');
        assert.equal(m.message.channelId, card.channelId);
        assert.equal(m.message.messageId, card.messageId);
        assert.ok(m.dedupeKey);
        assert.equal(m.text, undefined);
      });

      test('a person can send any id: it comes through as given, for the core to look up, never as a trusted meaning', async () => {
        const card = await s.card(room(), 'Do it?', BUTTONS);
        const m = await h.press(user, 'x:never-offered', card);
        assert.equal(m?.action, 'x:never-offered');
      });

      test('the message of a press is what edit() takes: the card turns into text without buttons', async () => {
        const card = await s.card(room(), 'Do it?', BUTTONS);
        const m = await h.press(user, 'x:ok', card);
        await s.edit(m.message, 'Done.');
        const now = h.seen(card);
        assert.equal(now.text, 'Done.');
        assert.deepEqual(now.buttons, []);
      });

      test('the answer to a press is deferred or null, and an id over ACTION_MAX is not a press', async () => {
        const card = await s.card(room(), 'Do it?', BUTTONS);
        const m = await h.press(user, 'x:ok', card);
        if (s.defer) { const d = s.defer(m); assert.ok(d === null || typeof d === 'object'); }
        assert.equal(await h.press(user, 'x'.repeat(ACTION_MAX + 1), card), null);
        if (h.can?.maxActionId) assert.equal((await h.press(user, 'x'.repeat(ACTION_MAX), card))?.action.length, ACTION_MAX);
      });
    });

    describe('forms', () => {
      const form = { id: 'settings:some-id', title: 'The settings of a bot with a long name', fields: [
        { id: 'name', label: 'Name', hint: 'What people see.', value: 'Fox', max: 40, required: true },
        { id: 'job', label: 'Instructions', value: 'be <b> & "nice"\nalways', max: 4000, lines: true },
        { id: 'greeting', label: 'Greeting', value: '', max: 500 },
        { id: 'joins', label: 'Joins in', value: 'quiet', options: [{ id: 'off', label: 'Off' }, { id: 'quiet', label: 'Quiet' }], required: true },
      ] };
      const opened = async () => { const { incoming } = await h.hear('command', { user, text: 'settings' }); return { incoming, shown: h.formShown(await s.open(incoming, form)) }; };

      test('only a command that came just now can open one, and what it says is what is there', async (t) => {
        if (needs(t, s.open, 'no forms')) return;
        const { incoming, shown } = await opened();
        assert.equal(s.opens(incoming), true);
        assert.equal(s.opens({ ...incoming }), false, 'the same words from elsewhere');
        assert.equal(s.opens((await h.hear('dm', { user, text: 'settings' })).incoming), false);
        assert.deepEqual(shown.values, { name: 'Fox', job: form.fields[1].value, greeting: '', joins: 'quiet' });
      });

      test('what is sent comes back as an Incoming with the form, the person and the words', async (t) => {
        if (needs(t, s.open, 'no forms')) return;
        const { shown } = await opened();
        const request = h.submit(user, shown, { greeting: 'Ahoy <you> & "all"' });
        const m = await h.receive(request);
        const { dedupeKey, ...rest } = m;
        assert.deepEqual(rest, { kind: 'form', surface: s.name, workspaceId: rest.workspaceId, externalUserId: user, form: form.id, values: { ...rest.values, greeting: 'Ahoy <you> & "all"' } });
        for (const f of form.fields) if (f.id in rest.values && f.id !== 'greeting') assert.equal(rest.values[f.id], f.value, 'one left alone may be missing');
        assert.equal((await h.receive(request)).dedupeKey, dedupeKey, 'the same delivery twice is one');
        assert.notEqual((await h.receive(h.submit(user, shown, { greeting: 'Hi' }))).dedupeKey, dedupeKey);
        assert.equal((await h.receive(h.submit(user, shown, { joins: 'off' }))).values.joins, 'off', 'what was picked, by its id');
        assert.equal(await h.receive(h.submitElsewhere(user, shown)), null, 'one for another app');
      });

      test('several can be picked from a list, also none; a note stands below it', async (t) => {
        if (needs(t, s.open, 'no forms')) return;
        const pick = (value) => ({ id: 'tools:some-id', title: 'Tools', note: 'What it does.', fields: [{ id: 'tools', label: 'Tools', several: true, value,
          options: [{ id: '+weather', label: 'Weather', hint: 'Now & later' }, { id: 'b', label: 'Books' }, { id: 'c', label: 'Films' }] }] });
        const open = async (value) => h.formShown(await s.open((await h.hear('command', { user, text: 'tools' })).incoming, pick(value)));
        const sent = async (shown, values) => (await h.receive(h.submit(user, shown, values))).values;
        const some = await open('+weather c');
        assert.deepEqual(some.values, { tools: '+weather c' });
        assert.deepEqual(await sent(some, {}), { tools: '+weather c' });
        assert.deepEqual(await sent(some, { tools: 'b c' }), { tools: 'b c' });
        assert.deepEqual(await sent(some, { tools: '' }), { tools: '' }, 'none is an answer too');
        const none = await open('');
        assert.deepEqual(none.values, { tools: '' });
        assert.deepEqual(await sent(none, { tools: 'b' }), { tools: 'b' });
      });

      test('one can be picked from a list that starts with none, and the answer to a form can have a button to a page', async (t) => {
        if (needs(t, s.open, 'no forms')) return;
        const form2 = { id: 'tools:some-id', title: 'Tools', fields: [{ id: 'connect', label: 'Connect', value: '', options: [{ id: 'linear', label: 'Linear', hint: 'Sign in' }, { id: '+', label: 'Another' }] }] };
        const shown = h.formShown(await s.open((await h.hear('command', { user, text: 'tools' })).incoming, form2));
        assert.deepEqual(shown.values, { connect: '' });
        assert.ok(!(await h.receive(h.submit(user, shown, {}))).values.connect, 'left alone');
        const m = await h.receive(h.submit(user, shown, { connect: '+' }));
        assert.equal(m.values.connect, '+');
        const url = 'https://archie.example.com/#connect=some-token&tool=linear&bot=notes';
        const buttons = (body) => { const found = []; JSON.stringify(body, (_, v) => { if (v?.url) found.push(v.url); return v; }); return found; };
        assert.deepEqual([buttons(s.answer('Go on there', m, undefined, { label: 'Connect Linear', url })), buttons(s.answer('Go on there', m))], [[url], []]);
      });
    });

    describe('answers to commands', () => {
      test('answer() is a JSON body, and it carries the text', async () => {
        const body = s.answer('Only you read this');
        assert.ok(body && typeof body === 'object');
        assert.ok(JSON.stringify(body).includes('Only you read this'));
        assert.doesNotThrow(() => JSON.stringify(s.answer(null)), 'null text: nothing to say, still a body');
        assert.ok(s.answer(null) && typeof s.answer(null) === 'object');
      });

      test('a command is answered to that person alone, by the route the gateway takes: defer() then finish(), or answer()', async () => {
        const text = `secret ${word()}`;
        const { incoming, request } = await h.hear('command', { user, text: 'link' });
        const ack = s.defer?.(incoming) ?? null;
        if (!ack) {
          const body = s.answer(text);
          assert.ok(h.ephemeral(body), 'the answer is shown to that person only');
          return;
        }
        assert.ok(h.ephemeral(ack), 'the acknowledgement shows nothing, or only to them');
        await s.finish(incoming, text);
        assert.ok(h.shown(request, user).includes(text), 'the exact text reached that person');
        assert.equal(h.shownPrivately(request), true, 'and was made for them alone');
        assert.deepEqual(h.audiences(text), [], 'no copy anywhere else: not in the room, not in another message');
      });

      test('a deferred answer is asked about right before it is sent: once the caller says no, nothing goes out', async () => {
        for (const failed of [false, true]) {
          const text = `late ${word()}`;
          const { incoming, request } = await h.hear('command', { user, text: 'link' });
          if (!s.finish || !s.defer?.(incoming)) return;
          const over = Object.assign(new Error('not yours any more'), { mine: true });
          await assert.rejects(s.finish(incoming, text, failed, { check: async () => { throw over; } }), (e) => e === over);
          assert.deepEqual(h.shown(request, user).filter(Boolean), []);
          assert.deepEqual(h.audiences(text), []);
          await s.finish(incoming, text, false, { check: async () => {} });
          assert.ok(h.shown(request, user).includes(text));
        }
      });

      test('an answer given in place (no defer) is the exact text, shown to that person only', async (t) => {
        if (needs(t, h.can?.plainCommand, 'every command of this service is deferred')) return;
        const text = `plain ${word()}`;
        const { incoming } = await h.hear('command', { user, text: 'link', plain: true });
        assert.equal(s.defer?.(incoming) ?? null, null);
        const body = s.answer(text, incoming);
        assert.ok(h.ephemeral(body));
        assert.ok(JSON.stringify(body).includes(text), 'the exact text');
        assert.deepEqual(h.audiences(text), [], 'and nobody else was told');
      });

      test('a command that failed tells the person, and only them', async () => {
        if (!s.finish) return;
        const { incoming, request } = await h.hear('command', { user, text: 'link' });
        if (!s.defer?.(incoming)) return;
        await s.finish(incoming, null, true);
        assert.ok(h.shown(request, user).some((t) => typeof t === 'string' && t.length > 0), 'a failure is told');
        assert.equal(h.shownPrivately(request), true, 'and as a private message, not a public follow-up');
      });

      test('a press that failed tells the person privately', async () => {
        if (!s.finish) return;
        const card = await s.card(room(), 'Do it?', BUTTONS);
        const m = await h.press(user, 'x:ok', card);
        if (!s.defer?.(m)) return;
        const mark = h.mark();
        await s.finish(m, null, true);
        assert.equal(h.toldPrivately(mark, user, m), true, 'told by a private follow-up, and the shared card and room are as they were');
      });

      test('finish() on a press with nothing to say adds no message', async () => {
        if (!s.finish) return;
        const card = await s.card(room(), 'Do it?', BUTTONS);
        const m = await h.press(user, 'x:ok', card);
        const d = s.defer?.(m);
        if (!d) return;
        const mark = h.mark();
        await s.finish(m, null, false);
        assert.equal(h.quietSince(mark), true, 'a press that worked says nothing more: the card shows what came of it');
      });
    });

    describe('reply, post, edit', () => {
      test('reply() lands in the conversation it answers, and returns what edit() takes', async () => {
        const at = await conversation();
        const text = `reply ${word()}`;
        const ref = await s.reply(at, text);
        assert.ok(ref.channelId && ref.messageId);
        assert.equal(h.seen(ref).text, text);
        assert.equal(ref.channelId, at.channelId, 'in the channel it was said in');
        assert.ok(h.inConversation(ref, at), 'in place: the thread (Slack), or inline / the thread there is (Discord)');
        assert.deepEqual(h.audiences(text), h.can?.mention ? ['room'] : [`dm:${user}`]);
      });

      test('reply() in a direct message answers there', async () => {
        const { incoming: at } = await h.hear('dm', { user, text: `dm ${word()}` });
        const text = `in dm ${word()}`;
        const ref = await s.reply(at, text);
        assert.deepEqual(h.audiences(text), [`dm:${user}`]);
        assert.equal(h.seen(ref).text, text);
      });

      test('post() puts a message in the channel, in no thread', async () => {
        const text = `post ${word()}`;
        const ref = await s.post(room(), text);
        assert.equal(ref.channelId, room().channelId, 'in the channel asked for');
        assert.equal(h.seen(ref).text, text);
        assert.equal(h.topLevel(ref), true);
      });

      test('a text of every size parts() makes can be sent one piece after the other, in order', async () => {
        const at = await conversation();
        const refs = [];
        for (const p of s.parts(long(300))) refs.push(await s.reply(at, p));
        assert.ok(refs.length > 1);
        const sent = refs.map((r) => h.seen(r).text);
        assert.deepEqual(sent, s.parts(long(300)), 'each part as it was cut');
        assert.ok(rebuilds(long(300), sent));
      });

      test('edit() replaces the text of a message of ours and nothing else', async () => {
        const at = await conversation();
        const before = await s.reply(at, `before ${word()}`);
        const other = await s.reply(at, 'untouched');
        const text = `after ${word()}`;
        await s.edit(before, text);
        assert.equal(h.seen(before).text, text);
        assert.equal(h.seen(other).text, 'untouched');
        assert.equal(h.seen(before).edits, 1);
      });

      test('a bot identity (`as`) is shown or left out, but the words arrive and edit() keeps working', async () => {
        const at = await conversation();
        const as = botIdentity({ name: 'notes', icon: 'owl' });
        const text = `as ${word()}`;
        const ref = await s.reply({ ...at, as }, text);
        assert.ok(h.seen(ref).text.includes(text));
        await s.edit(ref, `edited ${text}`);
        assert.ok(h.seen(ref).text.includes(`edited ${text}`));
        assert.ok((await s.post({ ...room(), as }, `p ${text}`)).messageId);
      });

      test('an error that says "refused" means it surely was not done', async () => {
        const count = h.count();
        await assert.rejects(s.edit(h.ghost(room()), 'nobody home'), (e) => e instanceof Error && e.refused === true);
        assert.equal(h.count(), count);
      });
    });

    describe('check: the caller may stop a send that would be sent again', () => {
      test('"too many requests" is waited for and sent again, once', async (t) => {
        if (needs(t, h.can?.retry, 'the service has no rate limit answer')) return;
        const at = await conversation();
        const count = h.count();
        h.slowDown(1);
        await s.reply(at, `slow ${word()}`);
        assert.equal(h.count(), count + 1);
      });

      test('after a refused first try, check() is asked before the second, and what it throws stops it', async (t) => {
        if (needs(t, h.can?.retry, 'the service has no rate limit answer')) return;
        const at = await conversation();
        const count = h.count();
        const before = h.sends();
        h.slowDown(1);
        const stop = new Error('the claim has gone');
        let reached = null;
        await assert.rejects(s.reply(at, 'never', { check: async () => { reached = h.sends() - before; throw stop; } }), (e) => e === stop);
        assert.equal(reached, 1, 'check() came after the first request reached the service, and before another');
        assert.equal(h.sends() - before, 1, 'exactly one request: no second send');
        assert.equal(h.count(), count);
        h.slowDown(0);
      });

      test('card() and dm() ask check() before the message itself', async () => {
        const count = h.count();
        const before = h.sends();
        const stop = new Error('the claim has gone');
        let asked = 0;
        const check = async () => { asked++; throw stop; };
        await assert.rejects(s.card(room(), 'never', BUTTONS, { check }), (e) => e === stop);
        await assert.rejects(s.dm({ externalUserId: user }, 'never', { check }), (e) => e === stop);
        assert.equal(asked, 2);
        assert.equal(h.sends() - before, 0, 'no message was sent');
        assert.equal(h.count(), count);
      });

      test('a claim lost while the direct message is being opened stops it before anything is posted', async (t) => {
        if (needs(t, h.can?.twoStepDm, 'the service has no separate request to open a direct message')) return;
        for (const send of [(o) => s.dm({ externalUserId: user }, 'never', o), (o) => s.card({ externalUserId: user }, 'never', BUTTONS, o)]) {
          const opens = h.opens();
          const before = h.sends();
          const stop = new Error('the claim has gone');
          let late = false;
          const check = async () => { if (h.opens() > opens) { late = true; throw stop; } }; // fine until the service has opened it
          await assert.rejects(send({ check }), (e) => e === stop);
          assert.equal(late, true, 'check() was asked after the open');
          assert.equal(h.sends() - before, 0);
        }
      });

      test('an error with an unclear outcome does not say "refused": the message may be there', async () => {
        const at = await conversation();
        const ref = await s.reply(at, `unclear ${word()}`);
        h.breakNext();
        await assert.rejects(s.edit(ref, 'maybe'), (e) => e instanceof Error && e.refused !== true);
        h.breakNext();
        await assert.rejects(s.reply(at, 'maybe'), (e) => e instanceof Error && e.refused !== true);
      });
    });

    describe('cards', () => {
      test('card() to a thread shows its text and buttons, and returns what edit() takes', async () => {
        const at = await conversation();
        const ref = await s.card(at, 'Send it?', BUTTONS);
        const m = h.seen(ref);
        assert.equal(m.text, 'Send it?');
        assert.deepEqual(m.buttons.map((b) => b.action), ['x:ok', 'x:no']);
        assert.deepEqual(m.buttons.map((b) => b.label), ['Yes', 'No']);
        assert.ok(h.inConversation(ref, at));
      });

      test('card() to a channel, and to a person (their own direct message)', async () => {
        const inRoom = await s.card(room(), 'In the room', BUTTONS);
        assert.equal(h.seen(inRoom).buttons.length, 2);
        const text = `to a person ${word()}`;
        const mine = await s.card({ externalUserId: user }, text, BUTTONS);
        assert.deepEqual(h.audiences(text), [`dm:${user}`]);
        assert.equal(h.seen(mine).buttons.length, 2);
      });

      test('edit() takes the buttons away and sets the text', async () => {
        const ref = await s.card(room(), 'Send it?', BUTTONS);
        await s.edit(ref, 'Sent.');
        assert.deepEqual(h.seen(ref), { text: 'Sent.', buttons: [], edits: 1 });
      });

      test('a card of a long text still has its buttons on the message it returns', async () => {
        const ref = await s.card(room(), long(400), BUTTONS);
        assert.equal(h.seen(ref).buttons.length, 2);
      });

      test('card() with single (the tool-approval cards pass it): a short card arrives whole, to that person alone', async () => {
        const text = `approve ${word()}: send "a < b & c" to somebody`;
        const ref = await s.card({ externalUserId: user }, text, BUTTONS, { single: true });
        assert.deepEqual(h.seen(ref), { text, buttons: BUTTONS.map(({ action, label }) => ({ action, label })), edits: 0 });
        assert.deepEqual(h.audiences(text), [`dm:${user}`]);
      });

      test('card() with single and a text too long for one message: whole in one message, or refused with nothing sent', async () => {
        const text = `${word()}\n${long(400)}`;
        const before = h.sends();
        const count = h.count();
        let ref = null;
        try { ref = await s.card({ externalUserId: user }, text, BUTTONS, { single: true }); } catch (e) { assert.equal(e.refused, true, 'refused: surely nothing was sent'); }
        if (ref) {
          const m = h.seen(ref);
          assert.equal(m.text, text, 'never a clipped card: what is approved is all there');
          assert.deepEqual(m.buttons, BUTTONS.map(({ action, label }) => ({ action, label })));
          assert.deepEqual(h.audiences(text), [`dm:${user}`], 'to that person alone');
          assert.equal(h.count(), count + 1);
        } else {
          assert.equal(h.count(), count);
          assert.equal(h.sends() - before, 0, 'no request to post anything');
        }
      });

      test('a card with an id over ACTION_MAX, or none, is refused before anything is sent; an id of exactly ACTION_MAX is fine where the service takes it', async () => {
        const count = h.count();
        if (h.can?.refusesEmptyCards) await assert.rejects(s.card(room(), 'x', []));
        await assert.rejects(s.card(room(), 'x', [{ action: 'x'.repeat(ACTION_MAX + 1), label: 'Long' }]));
        await assert.rejects(s.card(room(), 'x', [{ action: '', label: 'No id' }]));
        assert.equal(h.count(), count);
        if (h.can?.maxActionId) assert.ok((await s.card(room(), 'x', [{ action: 'x'.repeat(ACTION_MAX), label: 'Longest' }])).messageId);
      });
    });

    describe('whisper and dm', () => {
      test('whisper() is seen by one person only: a direct message if the surface says it can\'t do better', async () => {
        const at = await conversation();
        const text = `whisper ${word()}`;
        await s.whisper(at, text);
        const where = h.audiences(text);
        assert.equal(where.length, 1);
        assert.ok(!where.includes('room'), 'nobody else can read it');
        assert.ok([`dm:${user}`, `only:${user}`].includes(where[0]), `exactly to ${user}, not to anyone else`);
        if (s.whispersByDm) assert.ok(where[0].startsWith('dm:'), 'whispersByDm: a whisper is a direct message');
      });

      // FINDING F2 (see README): Slack opens a direct message only with people on the allowed list; Discord with anyone.
      // The contract does not say which it is. Left as `todo` until it does, so a surface that is open is visible, not red.
      test('dm() and card() to someone who is not on the allowed list are refused before anything is sent', { todo: 'F2: the contract does not say; Discord sends' }, async () => {
        const stranger = h.user(); // never allowed
        const count = h.count();
        await assert.rejects(s.dm({ externalUserId: stranger }, 'hello stranger'), (e) => e.refused === true);
        await assert.rejects(s.card({ externalUserId: stranger }, 'hello stranger', BUTTONS), (e) => e.refused === true);
        assert.equal(h.count(), count);
      });

      test('dm() writes to a person, and returns what edit() takes', async () => {
        const text = `dm ${word()}`;
        const ref = await s.dm({ externalUserId: user }, text);
        assert.deepEqual(h.audiences(text), [`dm:${user}`]);
        await s.edit(ref, `${text} edited`);
        assert.equal(h.seen(ref).text, `${text} edited`);
      });
    });

    describe('react and working (optional)', () => {
      test('react() puts the named reaction on the message that started the run, and on no other', async (t) => {
        if (needs(t, s.react, 'no reactions')) return;
        const { incoming } = await h.hear(h.can?.mention ? 'mention' : 'dm', { user, text: `react ${word()}` });
        const { incoming: other } = await h.hear(h.can?.mention ? 'mention' : 'dm', { user, text: `not this ${word()}` });
        await s.react(incoming.react, 'thumbsup');
        assert.deepEqual(h.reactionsOn(incoming.react), ['thumbsup']);
        assert.deepEqual(h.reactionsOn(other.react), []);
        for (const bad of ['not_allowed', '', 'thumbsup ', ':thumbsup:', '../x']) {
          await assert.rejects(s.react(incoming.react, bad), (e) => e.refused === true, JSON.stringify(bad));
        }
        assert.deepEqual(h.reactionsOn(incoming.react), ['thumbsup']);
        const names = ['thumbsup', 'heart', 'owl', '100', 'flag-no', 'pirate_flag', 'female-technologist'];
        for (const name of names.filter((x) => x !== 'thumbsup')) await s.react(incoming.react, name);
        assert.deepEqual([...h.reactionsOn(incoming.react)].sort(), [...names].sort(), 'any standard emoji, each as itself');
        assert.deepEqual(h.reactionsOn(other.react), []);
      });

      test('working() shows that the bot is at work, and stop() ends it and never throws, also twice', async (t) => {
        if (needs(t, s.working && h.can?.working, 'no working indicator')) return;
        h.showStatus();
        const at = await conversation();
        const seen = h.statusTrace().length;
        const stop = await s.working(at); // with the status turned on, the service takes it
        assert.equal(typeof stop, 'function');
        assert.ok(h.statusTrace().length > seen, 'the indicator was asked for');
        await stop();
        assert.equal(await h.stoppedWorking(), true, 'and taken away again');
        await stop();
      });

      test('working() asks check() before it shows anything', async (t) => {
        if (needs(t, s.working && h.can?.working, 'no working indicator')) return;
        h.showStatus();
        const at = await conversation();
        const seen = h.statusTrace().length;
        const stop = new Error('the claim has gone');
        await assert.rejects(s.working(at, { check: async () => { throw stop; } }), (e) => e === stop);
        assert.equal(h.statusTrace().length, seen);
      });
    });

    describe('beyond the written contract: what any chat surface should hold', () => {
      test('a text cannot ping everyone', async (t) => {
        if (needs(t, h.can?.pinging, 'no way to see pings')) return;
        const at = await conversation();
        await s.reply(at, h.pinging.text);
        await s.post(room(), h.pinging.text);
        assert.equal(h.pinging.pinged(), false);
      });
    });
  });
}
