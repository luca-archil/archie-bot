// What to do with something a person wrote to archie: start a run for the right bot, or answer them directly.
// It knows nothing about a particular chat service. Everything that must not be lost is in the database before the
// service gets its answer; posting comes after that, in `later`.
import { createConnectLink } from '@archie/web/access';

export const MAX_QUEUED = 20; // per user
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/; // as in the bots table
const JOB_MAX = 4000;
const MAX_BOTS = 3;

const HELP = 'You can write:\n/archie new <name> "<what it should do>"\n/archie list\n/archie delete <name>\nThen message me, starting with the bot\'s name.';
const CLOSED = "archie isn't open yet: bots and signing in to Claude are still switched off. I'll be more use soon.";

/**
 * @param {object} o
 * @param {object} o.db
 * @param {Record<string, import('@archie/core').Surface>} o.surfaces
 * @param {string} o.origin    archie web, for sign-in links
 * @param {boolean} o.botsOn   false: say that archie isn't open yet, and start nothing
 */
export function createRouter({ db, surfaces, origin, botsOn }) {
  const rows = async (sql, params) => (await db.query(sql, params)).rows;
  const link = (m) => createConnectLink(db, { origin, surface: m.surface, workspaceId: m.workspaceId, externalUserId: m.externalUserId });
  const bots = (userId) => rows('SELECT id, name, job, ready_at IS NOT NULL AS ready FROM bots WHERE user_id = $1 AND deleted_at IS NULL ORDER BY created_at, id', [userId]);
  const userOf = async (m) => (await rows(`SELECT u.id, u.claude_signed_in, u.sandbox_id FROM identities i JOIN users u ON u.id = i.user_id
    WHERE i.surface = $1 AND i.workspace_id = $2 AND i.external_user_id = $3`, [m.surface, m.workspaceId, m.externalUserId]))[0] ?? null;
  // What was decided about an event is written once, in the same statement as the run or chore it leads to. Until then a
  // repeated event is a new one; afterwards it starts nothing, whatever has changed since.
  const seen = async (m) => (await rows('SELECT answer FROM surface_events WHERE dedupe_key = $1', [m.dedupeKey]))[0] ?? null;
  /** True if this delivery decided: the event leads to an answer only. */
  async function first(m, answer = null) {
    await db.query("DELETE FROM surface_events WHERE created_at < now() - interval '1 day'");
    return (await rows('INSERT INTO surface_events (dedupe_key, answer) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING 1', [m.dedupeKey, answer])).length > 0;
  }

  async function message(m) {
    if (await seen(m)) return {};
    const surface = surfaces[m.surface];
    /** Say it where they wrote, but so that only they see it. */
    const say = async (text) => {
      if (!await first(m)) return {};
      return { later: () => (m.private ? surface.reply(m, text) : surface.whisper(m, text)) };
    };
    if (!botsOn) return say(CLOSED);
    const user = await userOf(m);
    const all = user ? await bots(user.id) : [];
    const ready = all.filter((b) => b.ready);
    if (!user?.claude_signed_in || !all.length) {
      const url = await link(m); // before first(): if it fails, the event must still count as new when it is sent again
      if (!await first(m)) return {};
      const why = !user ? 'Hi, I\'m archie. To get started, connect your account and sign in to Claude here:'
        : !user.claude_signed_in ? 'You need to sign in to Claude (again) before your bots can work:' : 'You have no bots yet. Make your first one here:';
      return { later: async () => {
        // The link signs in whoever is logged in to Slack as this person, so it only ever goes to their own messages.
        await surface.dm(m, `${why}\n${url}\nIt works once, for 15 minutes, and only for you.`);
        if (!m.private) await surface.whisper(m, 'I sent you a direct message.');
      } };
    }
    if (!ready.length) return say('Your bot isn\'t ready yet. Give it a minute, or finish making it with /archie new.');

    const [, word = '', rest = ''] = /^(\S+)\s*([\s\S]*)$/.exec(m.text) ?? [];
    const named = ready.find((b) => b.name === word.replace(/^@/, '').replace(/[:,]$/, '').toLowerCase());
    let bot = named;
    if (!bot) {
      const [t] = await rows('SELECT bot_id FROM threads WHERE surface = $1 AND workspace_id = $2 AND channel_id = $3 AND thread_id = $4 AND user_id = $5',
        [m.surface, m.workspaceId, m.channelId, m.threadId, user.id]);
      bot = ready.find((b) => b.id === t?.bot_id) ?? (ready.length === 1 ? ready[0] : null);
    }
    if (!bot) return say(`Which bot? Start your message with its name: ${ready.map((b) => b.name).join(', ')}.`);
    const text = named ? rest : m.text;
    if (!text) return say(`What should ${bot.name} do? Write it after the name.`);

    // One statement, so a message either has its run and its thread, or nothing of it is on record and the service sends it again.
    const made = await rows(
      `WITH event AS (INSERT INTO surface_events (dedupe_key) VALUES ($5) ON CONFLICT DO NOTHING RETURNING 1),
       run AS (
         INSERT INTO runs (user_id, bot_id, trigger_kind, event, reply_to)
         SELECT $1, $2, 'message', $3::jsonb, $4::jsonb FROM event
         WHERE (SELECT count(*) FROM runs WHERE user_id = $1 AND status = 'queued') < $6 RETURNING id),
       thread AS (
         INSERT INTO threads (surface, workspace_id, channel_id, thread_id, user_id, bot_id)
         SELECT $7, $8, $9, $10, $1, $2 FROM run
         ON CONFLICT (surface, workspace_id, channel_id, thread_id, user_id) DO UPDATE SET updated_at = now(), bot_id = excluded.bot_id,
           session_id = CASE WHEN threads.bot_id = excluded.bot_id THEN threads.session_id END)
       SELECT (SELECT count(*)::int FROM run) AS runs FROM event`,
      [user.id, bot.id, JSON.stringify({ kind: 'message', text }),
        JSON.stringify({ surface: m.surface, workspaceId: m.workspaceId, channelId: m.channelId, threadId: m.threadId }), m.dedupeKey, MAX_QUEUED,
        m.surface, m.workspaceId, m.channelId, m.threadId]);
    if (!made.length || made[0].runs) return {}; // another delivery decided, or it is queued
    const full = 'Your bots have a lot waiting already. Try again when they have caught up.';
    return { later: () => (m.private ? surface.reply(m, full) : surface.whisper(m, full)) };
  }

  const linkAnswer = async (m) => ({ answer: `First connect your account and sign in to Claude here:\n${await link(m)}\nIt works once, for 15 minutes, and only for you.` });
  async function command(m) {
    const { answer, chore, secret } = await seen(m) ? {} : await decide(m);
    if (answer) {
      // Links aren't stored: they let someone in. A repeated command gets a new one.
      const mine = chore ? (await rows(
        `WITH event AS (INSERT INTO surface_events (dedupe_key, answer) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING 1)
         INSERT INTO chores (user_id, kind, args, tell) SELECT $3, $4, $5::jsonb, $6::jsonb FROM event RETURNING 1`,
        [m.dedupeKey, answer, chore.userId, chore.kind, JSON.stringify(chore.args), JSON.stringify({ surface: m.surface, workspaceId: m.workspaceId, externalUserId: m.externalUserId })])).length > 0
        : await first(m, secret ? null : answer);
      if (mine) return { answer };
    }
    const before = await seen(m);
    return before?.answer ? { answer: before.answer } : linkAnswer(m);
  }
  /** What a command leads to. Changes nothing. */
  async function decide(m) {
    if (!botsOn) return { answer: CLOSED };
    const [, verb = 'help', name = '', rest = ''] = /^(\S+)\s*(\S*)\s*([\s\S]*)$/.exec(m.text) ?? [];
    if (!['new', 'list', 'delete'].includes(verb)) return { answer: HELP };
    const user = await userOf(m);
    if (!user?.sandbox_id) return { ...await linkAnswer(m), secret: true };
    const all = await bots(user.id);
    if (verb === 'list') {
      return { answer: all.length ? all.map((b) => `${b.name}${b.ready ? '' : ' (not ready yet)'}: ${b.job.split('\n')[0].slice(0, 120)}`).join('\n') : 'You have no bots yet. Make one with /archie new <name> "<what it should do>".' };
    }
    const bot = all.find((b) => b.name === name.toLowerCase());
    if (verb === 'new') {
      const job = rest.trim().replace(/^["“”]([\s\S]*)["“”]$/, '$1').trim();
      if (!NAME_RE.test(name)) return { answer: 'A name is up to 40 small letters, digits or dashes, like "notes".' };
      if (!job || job.length > JOB_MAX) return { answer: `Say what it should do, like: /archie new ${name} "Keep my shopping list."` };
      if (bot?.ready) return { answer: `You already have a bot called ${name}.` };
      if (!bot && all.length >= MAX_BOTS) return { answer: `You can have ${MAX_BOTS} bots. Delete one first with /archie delete <name>.` };
      return { answer: `Making ${name}. I'll message you when it's ready, in about a minute.`, chore: { userId: user.id, kind: 'new_bot', args: { name, job } } };
    }
    if (!bot) return { answer: `You have no bot called ${name || '(no name given)'}.` };
    if (rest.trim().toLowerCase() !== 'yes') return { answer: `This deletes ${bot.name} with everything it remembers and all its files. That can't be undone. To go ahead: /archie delete ${bot.name} yes` };
    return { answer: `Deleting ${bot.name}. I'll message you when it's gone.`, chore: { userId: user.id, kind: 'delete_bot', args: { botId: bot.id, name: bot.name } } };
  }

  /** @returns {Promise<{ answer?: string, later?: () => Promise<unknown> }>}  answer: for a command, shown to that person only */
  return (incoming) => (incoming.kind === 'command' ? command(incoming) : message(incoming));
}
