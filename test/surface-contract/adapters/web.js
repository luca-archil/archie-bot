// How the contract suite drives archie's own page: its real adapter, on the test database. See ../README.md for the shape.
import { randomUUID } from 'node:crypto';
import { createPageChat } from '../../../apps/web/src/page-chat.js';
import { migrateUp } from '../../../packages/db/src/index.js';
import { asService, openTestDb } from '../../../packages/db/test/helpers.js';

export async function make() {
  const db = await openTestDb();
  await migrateUp(db);
  const gateway = asService(db, 'gateway');
  let rows = []; // page_messages as they are now: the suite looks at them without waiting
  const edits = new Map();
  let sends = 0;
  let broken = 0;
  let last = Promise.resolve();
  const inTurn = (fn) => { const done = last.then(fn); last = done.catch(() => {}); return done; };
  const look = async () => { rows = (await db.query('SELECT id::text, user_id, bot_id, mine, text, buttons FROM page_messages ORDER BY page_messages.id')).rows; };
  const seenDb = {
    query: (sql, params) => inTurn(async () => {
      const says = /^\s*INSERT INTO page_messages/.test(sql);
      const changes = /^\s*UPDATE page_messages/.test(sql);
      if (says) sends++;
      if (broken > 0 && (says || changes)) { broken--; throw new Error('the connection was lost'); }
      const r = await gateway.query(sql, params);
      if (changes) for (const { id } of r.rows) edits.set(String(id), (edits.get(String(id)) ?? 0) + 1);
      if (says || changes) await look();
      return r;
    }),
  };
  const surface = createPageChat({ db: seenDb, pollMs: 5 });
  const bots = new Map(); // user -> their bot
  const allow = (user) => {
    bots.set(user, randomUUID());
    return inTurn(() => db.query(`WITH u AS (INSERT INTO users (id) VALUES ($1::uuid) RETURNING id), b AS (INSERT INTO bots (id, user_id, name, job, ready_at) SELECT $2::uuid, id, 'notes', 'be notes', now() FROM u)
      INSERT INTO identities (user_id, surface, workspace_id, external_user_id) SELECT id, 'web', '', id::text FROM u`, [user, bots.get(user)]));
  };
  const room = randomUUID();
  await allow(room);

  // What the page writes, and what listen() makes of it.
  const heard = new Map(); // inbox id -> its Incoming
  const stop = surface.listen(async (m) => { heard.set(m.dedupeKey, m); return null; });
  /** Puts it in the inbox (id: once more, as the same), waits until it is gone, and gives the Incoming it became, or null. */
  async function deliver(message, action = null, id = null) {
    const { rows: [{ id: item }] } = await db.query(`INSERT INTO page_inbox (id, message_id, action) OVERRIDING SYSTEM VALUE
      VALUES (coalesce($3::bigint, nextval(pg_get_serial_sequence('page_inbox', 'id'))), $1, $2) RETURNING id::text`, [message, action, id]);
    heard.delete(`web:${item}`);
    while ((await db.query('SELECT 1 FROM page_inbox WHERE id = $1', [item])).rows.length) await new Promise((r) => { setTimeout(r, 5); });
    return { incoming: heard.get(`web:${item}`) ?? null, item };
  }
  const write = async (user, text) => (await inTurn(() => db.query('INSERT INTO page_messages (user_id, bot_id, mine, text) VALUES ($1, $2, true, $3) RETURNING id::text', [user, bots.get(user), text]))).rows[0].id;
  const presses = new WeakMap();
  const press = async (_user, action, ref) => {
    const { incoming, item } = await deliver(ref.messageId, action);
    if (incoming) {
      // The page belongs to one person: whoever presses there is them. The suite's room is another account's page.
      incoming.externalUserId = _user;
      presses.set(incoming, { ref, action, item });
    }
    return incoming;
  };
  const find = (ref) => rows.find((m) => m.id === ref.messageId && m.user_id === ref.channelId);
  const ours = () => rows.filter((m) => !m.mine);

  return {
    surface,
    async stop() { await stop(); await db.close(); },
    user: () => randomUUID(),
    allow,
    room: { channelId: room },
    async hear(what, { user, text }) {
      const message = await write(user, what === 'command' ? `/archie ${text}` : text);
      const { incoming, item } = await deliver(message);
      return { incoming, request: null, again: async () => (await deliver(message, null, item)).incoming };
    },
    press,
    pressAgain: async (m) => { const { ref, action, item } = presses.get(m); return (await deliver(ref.messageId, action, item)).incoming; },
    ignored: {
      'a message that is only kept': async () => { const n = heard.size; await write(room, 'not in the inbox'); await new Promise((r) => { setTimeout(r, 30); }); return heard.size === n; },
      'a press with no button id': async (ref) => (await press(room, '', ref)) === null,
      'anything posted to the gateway': async () => (await surface.receive({ headers: {}, raw: Buffer.from('{}') })) === null,
    },
    seen(ref) { const m = find(ref); return m ? { text: m.text, buttons: m.buttons.map(({ action, label }) => ({ action, label })), edits: edits.get(m.id) ?? 0 } : null; },
    inConversation: (ref, incoming) => { const m = find(ref); return m?.user_id === incoming.channelId && m.bot_id === incoming.threadId; },
    topLevel: (ref) => find(ref)?.bot_id === null,
    audiences: (text) => ours().filter((m) => m.text.includes(text)).map((m) => `dm:${m.user_id}`),
    can: { refusesEmptyCards: true, maxActionId: true },
    count: () => ours().length,
    sends: () => sends,
    opens: () => 0, // nothing to open
    ghost: ({ channelId }) => ({ channelId, messageId: '999999999' }),
    breakNext(times = 1) { broken = times; },
    // A command is answered in the chat it was written in, which one person reads: answer() is what the gateway hands to listen().
    ephemeral: () => true,
    mark: () => ours().length,
    toldPrivately: (mark, user) => ours().slice(mark).every((m) => m.user_id === user),
    shown: () => [],
    shownPrivately: () => true,
    statusTrace: () => [],
    stoppedWorking: () => true,
  };
}
