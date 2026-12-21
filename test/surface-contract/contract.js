// The Surface contract, as tests. Every chat platform plugs in behind `Surface` (packages/core/src/interfaces.js); this
// suite is what any implementation must pass. It knows nothing of Slack or Discord: an adapter (see README.md) says how
// to send a signed event into a surface and how to look at what the surface posted.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { assertImplements, SURFACE_METHODS, NotFromSurface, ACTION_MAX, REACTIONS, botIdentity } from '@archie/core';

const BUTTONS = [{ action: 'x:ok', label: 'Yes', style: 'primary' }, { action: 'x:no', label: 'No', style: 'danger' }];
const long = (n) => Array.from({ length: n }, (_, i) => `line ${i} of a long text`).join('\n');
const KINDS = ['message', 'command', 'press'];

export function contract(label, make) {
  describe(`surface contract: ${label}`, () => {
    let h; let s; let user; let seq = 0;
    const word = () => `w${Date.now().toString(36)}${++seq}`;
    /** A conversation to answer in: someone talks to the bot in a room, and the Incoming is what the core would hold. */
    const conversation = async (what = 'mention') => (await h.hear(what, { user, text: `hello ${word()}` })).incoming;
    const room = () => ({ ...h.room });

    before(async () => { h = await make(); s = h.surface; user = h.user(); h.allow(user); });
    after(async () => { await h.stop(); });

    describe('shape', () => {
      test('it has every method of the contract, a name and its paths', () => {
        assertImplements('Surface', s, SURFACE_METHODS);
        assert.equal(typeof s.name, 'string');
        assert.ok(s.name.length > 0);
        assert.ok(Array.isArray(s.paths) && s.paths.every((p) => typeof p === 'string' && p.startsWith('/')));
      });

      test('optional methods are functions when present', () => {
        for (const m of ['defer', 'finish', 'listen', 'working', 'react']) assert.ok(s[m] === undefined || typeof s[m] === 'function', m);
        assert.ok(s.whispersByDm === undefined || typeof s.whispersByDm === 'boolean');
        assert.equal(Boolean(s.defer), Boolean(s.finish), 'defer and finish go together: finish() is how a deferred answer is given');
      });

      test('parts() cuts a long text into at least one piece, loses nothing and keeps each piece sendable', async () => {
        assert.ok(s.parts('').length >= 1);
        assert.deepEqual(s.parts('short'), ['short']);
        const text = long(1200);
        const pieces = s.parts(text);
        assert.ok(pieces.length > 1);
        assert.ok(pieces.every((p) => typeof p === 'string' && p.length > 0));
        assert.equal(pieces.join('').replace(/\s/g, ''), text.replace(/\s/g, ''));
        const at = await conversation();
        for (const p of pieces.slice(0, 3)) await s.reply(at, p); // each is of a size the service takes
      });
    });

    describe('receive: who may speak to us', () => {
      test('a request that is not from the service throws NotFromSurface, whatever is wrong with it', async () => {
        for (const [why, r] of Object.entries(h.forged())) {
          await assert.rejects(h.receive(r), (e) => e instanceof NotFromSurface, why);
        }
      });

      test('a forged request is never turned into an Incoming, also when its body would be understood', async () => {
        const { request } = await h.hear('command', { user, text: 'list' });
        const forged = Object.values(h.forged());
        assert.ok(forged.length >= 5);
        let delivered = 0;
        for (const r of forged) { try { if (await h.receive(r)) delivered++; } catch { /* the right way out */ } }
        assert.equal(delivered, 0);
        assert.ok(request === null || request.body, 'the genuine command was signed');
      });

      test('the service\'s own check is answered with a body that has no kind', async () => {
        const { handshake } = h;
        assert.ok(handshake, 'an adapter says how its service checks us');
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

      test('a mention in a room: not private, text without the mention, a thread to answer in', async () => {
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

      test('a message in a thread that exists stays in that thread, in the same channel as the room', async () => {
        const m = await h.hearInThread({ user, text: `in a thread ${word()}` });
        assert.ok(m.threadId && m.channelId);
        assert.notEqual(m.threadId, m.react.messageId, 'the thread is the one it is in, not the message itself');
        const ref = await s.reply(m, `answer ${word()}`);
        assert.ok(h.inConversation(ref, m));
      });

      test('what a person typed arrives as typed: &, < and > come back as themselves', async () => {
        const text = `a < b & c > d "q" *x* ${word()}`;
        for (const what of ['dm', 'mention']) assert.equal((await h.hear(what, { user, text })).incoming.text, text, what);
        const ref = await s.reply(await conversation(), text);
        assert.equal(h.seen(ref).text, text, 'and goes out as typed');
      });

      test('the same event delivered twice has the same dedupeKey; two events have different ones', async () => {
        for (const what of ['dm', 'mention', 'command']) {
          const first = await h.hear(what, { user, text: `again ${word()}` });
          const again = await first.again();
          assert.equal(again.dedupeKey, first.incoming.dedupeKey, what);
          const other = await h.hear(what, { user, text: `another ${word()}` });
          assert.notEqual(other.incoming.dedupeKey, first.incoming.dedupeKey, what);
        }
      });

      test('an Incoming holds data only: it survives JSON, so it can be queued', async () => {
        for (const what of ['dm', 'mention', 'command']) {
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
        assert.equal((await h.press(user, 'x'.repeat(ACTION_MAX), card))?.action.length, ACTION_MAX);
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

      test('finish() gives the person what answer() would have said, and says so when it failed', async () => {
        if (!s.finish) return;
        const { incoming, request } = await h.hear('command', { user, text: 'list' });
        await s.finish(incoming, `answer ${word()}`);
        // Where the person sees it depends on the service; the adapter knows.
        assert.ok(h.shown(request, user).some((t) => typeof t === 'string' && /^answer /.test(t)), 'the text reached that person');
        const again = await h.hear('command', { user, text: 'list' });
        await s.finish(again.incoming, null, true);
        assert.ok(h.shown(again.request, user).some((t) => typeof t === 'string' && t.length > 0), 'a failure is told');
      });
    });

    describe('reply, post, edit', () => {
      test('reply() lands in the conversation it answers, and returns what edit() takes', async () => {
        const at = await conversation();
        const text = `reply ${word()}`;
        const ref = await s.reply(at, text);
        assert.ok(ref.channelId && ref.messageId);
        assert.equal(h.seen(ref).text, text);
        assert.ok(h.inConversation(ref, at), 'in place: the thread (Slack), or inline / the thread there is (Discord)');
        assert.deepEqual(h.audiences(text), ['room']);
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
        assert.equal(h.seen(ref).text, text);
        assert.equal(h.topLevel(ref), true);
      });

      test('a text of every size parts() makes can be sent one piece after the other, in order', async () => {
        const at = await conversation();
        const refs = [];
        for (const p of s.parts(long(300))) refs.push(await s.reply(at, p));
        assert.ok(refs.length > 1);
        assert.deepEqual(refs.map((r) => h.seen(r).text.replace(/\s/g, '')).join(''), long(300).replace(/\s/g, ''));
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
      test('"too many requests" is waited for and sent again, once', async () => {
        const at = await conversation();
        const count = h.count();
        h.slowDown(1);
        await s.reply(at, `slow ${word()}`);
        assert.equal(h.count(), count + 1);
      });

      test('check() is asked before the second try, and what it throws stops it, with nothing sent', async () => {
        const at = await conversation();
        const count = h.count();
        h.slowDown(1);
        const stop = new Error('the claim has gone');
        await assert.rejects(s.reply(at, 'never', { check: async () => { throw stop; } }), (e) => e === stop);
        assert.equal(h.count(), count);
        h.slowDown(0);
      });

      test('card() and dm() ask check() before the message itself', async () => {
        const count = h.count();
        const stop = new Error('the claim has gone');
        const check = async () => { throw stop; };
        await assert.rejects(s.card(room(), 'never', BUTTONS, { check }), (e) => e === stop);
        await assert.rejects(s.dm({ externalUserId: user }, 'never', { check }), (e) => e === stop);
        assert.equal(h.count(), count);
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

      test('card() with single (the tool-approval cards pass it) is one message with the buttons on it, or refused before anything is sent', async () => {
        const count = h.count();
        let ref = null;
        try { ref = await s.card({ externalUserId: user }, long(400), BUTTONS, { single: true }); } catch (e) { assert.equal(e.refused, true); }
        assert.equal(h.count(), ref ? count + 1 : count, 'never half a card');
        if (ref) assert.equal(h.seen(ref).buttons.length, 2);
      });

      test('a card with no buttons, or with an id over ACTION_MAX, is refused before anything is sent', async () => {
        const count = h.count();
        await assert.rejects(s.card(room(), 'x', []));
        await assert.rejects(s.card(room(), 'x', [{ action: 'x'.repeat(ACTION_MAX + 1), label: 'Long' }]));
        await assert.rejects(s.card(room(), 'x', [{ action: '', label: 'No id' }]));
        assert.equal(h.count(), count);
        assert.ok((await s.card(room(), 'x', [{ action: 'x'.repeat(ACTION_MAX), label: 'Longest' }])).messageId);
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
        assert.equal(where[0].endsWith(user) && /^(dm|only):/.test(where[0]), true, `to ${user}, not to anyone else`);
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
      test('react() puts a name from REACTIONS on the message that started the run, and nothing else', async () => {
        if (!s.react) return;
        const { incoming } = await h.hear('mention', { user, text: `react ${word()}` });
        await s.react(incoming.react, 'thumbsup');
        assert.equal(h.reactionsOn(incoming.react).length, 1);
        for (const bad of ['not_allowed', '', 'thumbsup ', ':thumbsup:', '../x']) {
          await assert.rejects(s.react(incoming.react, bad), (e) => e.refused === true, JSON.stringify(bad));
        }
        assert.equal(h.reactionsOn(incoming.react).length, 1);
        for (const name of Object.keys(REACTIONS).slice(0, 3)) await s.react(incoming.react, name);
        assert.ok(h.reactionsOn(incoming.react).length >= 3);
      });

      test('working() returns a stop() that never throws, also twice, or it throws itself when it can\'t show it', async () => {
        if (!s.working) return;
        h.showStatus();
        const at = await conversation();
        let stop;
        try { stop = await s.working(at); } catch { return; } // allowed: the core says "On it…" instead
        assert.equal(typeof stop, 'function');
        await stop();
        await stop();
      });
    });

    describe('beyond the written contract: what any chat surface should hold', () => {
      test('a text cannot ping everyone', async () => {
        const at = await conversation();
        await s.reply(at, h.pinging.text);
        await s.post(room(), h.pinging.text);
        assert.equal(h.pinging.pinged(), false);
      });
    });
  });
}
