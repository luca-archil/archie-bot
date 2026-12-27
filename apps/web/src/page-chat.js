// archie's own page as a place to chat: a Surface like Slack and Discord (packages/core/src/interfaces.js), whose service is two tables
// (packages/db/src/page-chat.js). The page writes what the owner says there (api/chat.js); listen() takes it in, in the gateway.
import { ACTION_MAX, split } from '@archie/core';
import { dbError, PAGE_CHAT } from '@archie/db';

const refused = (message) => Object.assign(new Error(message), { refused: true });
/** A command, as in Slack: "/archie list". Everything else is a message, also "/list" (the router knows its own words in a private message). */
const COMMAND = /^\s*\/archie(?:\s+([\s\S]*))?$/i;
const LATE = "archie wasn't listening for a while, so I didn't do anything with your last message or click here. Please send it again.";

/**
 * A channel is a person (their account's id, which is also their id here), a thread is one of their bots. Only an account that has opened the chat has an
 * identity of this surface, and nothing is written for any other. db: that of the gateway or the worker. pollMs: how often listen() looks.
 * @returns {import('@archie/core').Surface}
 */
export function createPageChat({ db, log = () => {}, pollMs = 1000 }) {
  const rows = async (sql, params) => (await db.query(sql, params)).rows;
  /** Without check(), or once it has said yes. A text that is too long is never cut here: that is for parts(). */
  async function write(to, text, buttons, o) {
    if (text.length > PAGE_CHAT.text) throw refused('too long for one message');
    await o?.check?.();
    const channelId = String(to.channelId ?? to.externalUserId);
    const [made] = await rows(`INSERT INTO page_messages (user_id, bot_id, text, buttons)
      SELECT i.user_id, (SELECT b.id FROM bots b WHERE b.id::text = $2 AND b.user_id = i.user_id AND b.deleted_at IS NULL), $3, $4::jsonb
      FROM identities i WHERE i.surface = 'web' AND i.workspace_id = '' AND i.external_user_id = $1 RETURNING id::text`,
    [channelId, to.threadId ?? null, text.replaceAll('\0', ''), JSON.stringify(buttons)]);
    if (!made) throw refused('nobody chats there');
    return { channelId, messageId: made.id };
  }
  const say = (to, text, o) => write(to, text, [], o);

  /** The oldest that nobody has begun, or whose gateway was gone before it was done. */
  const take = async () => (await rows(`UPDATE page_inbox i SET taken_at = now() FROM page_messages m WHERE m.id = i.message_id AND i.id = (
      SELECT id FROM page_inbox WHERE taken_at IS NULL OR taken_at < now() - interval '1 minute' ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING i.id::text, i.action, i.created_at < now() - interval '10 minutes' AS late, m.id::text AS message, m.user_id AS "user", m.bot_id AS bot, m.text`))[0];
  /** @returns {import('@archie/core').Incoming | null} */
  const incomingOf = ({ id, action, message, user, bot, text }) => {
    const who = { dedupeKey: `web:${id}`, surface: 'web', workspaceId: '', externalUserId: user };
    const at = { channelId: user, messageId: message };
    if (action === '' || action?.length > ACTION_MAX) return null;
    if (action !== null) return { kind: 'press', ...who, action, message: at };
    const place = { channelId: user, threadId: bot ?? message, private: true };
    const command = COMMAND.exec(text);
    if (command) return { kind: 'command', ...who, ...place, text: (command[1] ?? '').trim() };
    return { kind: 'message', ...who, ...place, text, ...(bot ? { bot } : {}), react: at };
  };

  return {
    name: 'web',
    appId: 'page', // there is only one: it says of a remembered direct message that it is with this
    paths: [],
    receive: async () => null, // nothing is posted to the gateway: listen()
    answer: (text) => (text === null ? {} : { text }),
    parts: (text) => split(text, PAGE_CHAT.part),
    reply: say,
    post: say,
    whisper: say, // nobody else reads it
    dm: (to, text, o) => say({ ...to, channelId: undefined }, text, o),
    async card(to, text, buttons, o) {
      if (!buttons.length || buttons.some((b) => !b.action || b.action.length > ACTION_MAX)) throw new TypeError(`a card needs buttons, with ids of at most ${ACTION_MAX} characters`);
      return write(to, text, buttons.map(({ action, label, style }) => ({ action, label, ...(style && { style }) })), o);
    },
    async edit({ channelId, messageId }, text, o) {
      if (!/^\d{1,18}$/.test(messageId)) throw refused('no such message');
      if (text.length > PAGE_CHAT.text) throw refused('too long for one message');
      await o?.check?.();
      const [done] = await rows(`UPDATE page_messages SET text = $3, buttons = '[]', changed_at = now()
        WHERE id = $1 AND user_id::text = $2 AND NOT mine RETURNING id`, [messageId, String(channelId), text.replaceAll('\0', '')]);
      if (!done) throw refused('no such message');
    },

    listen(onIncoming) {
      let stopped = false; let wake = () => {};
      const pause = () => new Promise((resolve) => { const timer = setTimeout(resolve, pollMs); wake = () => { clearTimeout(timer); resolve(); }; });
      async function next() {
        const item = await take();
        if (!item) return false;
        const m = incomingOf(item);
        const answer = item.late ? LATE : m && await onIncoming(m);
        if (answer) await say({ channelId: item.user, threadId: item.bot }, answer);
        await rows('DELETE FROM page_inbox WHERE id = $1', [item.id]);
        return true;
      }
      const running = (async () => {
        while (!stopped) {
          // What failed is taken again after a minute; the router starts nothing twice for it.
          const more = await next().catch((err) => { log('could not take in what was said on the page', dbError(err)); return false; });
          if (!more && !stopped) await pause();
        }
      })();
      return async () => { stopped = true; wake(); await running; };
    },
  };
}
