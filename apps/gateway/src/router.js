// What to do with something a person wrote to archie: start a run for the right bot, or answer them directly.
// It knows nothing about a particular chat service. Everything that must not be lost is in the database before the
// service gets its answer; posting comes after that, in `later`.
import { SIGN_IN_SURFACES } from '@archie/core';
import { askStop } from '@archie/db';
import { createConnectLink } from '@archie/web/access';
import { COMMANDS } from './commands/index.js';
import { peopleAsked, proposePeople } from './commands/people.js';
import { FORMS } from './forms/index.js';
import { PRESSES } from './presses/index.js';

/** Who presses a button that is for somebody else. */
export const NOT_YOURS = 'There is nothing here for you to answer.';
const DELETING = 'Your account is being deleted.';

export const MAX_QUEUED = 20; // per user

const CLOSED = "archie isn't open yet: bots and signing in to Claude are still switched off. I'll be more use soon.";
const invitedOnly = (m) => (linksHere(m) ? `archie is only for people who were invited, for now. Whoever runs it can add you, as ${m.surface}:${m.externalUserId}.` : 'Here archie only answers its owner.');

/**
 * @param {object} o
 * @param {object} o.db
 * @param {Record<string, import('@archie/core').Surface>} o.surfaces
 * @param {string} o.origin    archie web, for sign-in links
 * @param {boolean} o.botsOn   false: say that archie isn't open yet, and start nothing
 * @param {(who: { surface: string, externalUserId: string }) => boolean|Promise<boolean>} [o.allowed]   allowList() in packages/core; without it, nobody
 * @param {(who: { surface: string, externalUserId: string }) => boolean|Promise<boolean>} [o.toolsAllowed]   who may connect their own tools; without it, nobody
 * @param {(who: { surface: string, externalUserId: string }) => boolean|Promise<boolean>} [o.watchAllowed]
 * @param {ReturnType<import('@archie/connectors').toolsHere>|null} [o.tools]   which can be offered here, for the form; without it, none
 * @param {import('@archie/core').Command[]} [o.commands]
 * @param {import('@archie/core').Press[]} [o.presses]
 * @param {import('./forms/index.js').FormKind[]} [o.forms]
 */
const NOT_OPEN = "Connecting your own tools isn't open yet.";
const STALE = 'I can\'t use that form any more. Open it again.';

/** A sign-in link is for an account on Slack or Discord. On archie's own page, where only the owner is, there is none to send. */
const linksHere = (m) => SIGN_IN_SURFACES.includes(m.surface);

/** The place a conversation is kept under: an own app's is its own, and each generation of it, so none shares a Claude session with the shared app or an older one. */
const here = (m) => (m.via ? `${m.via}#${m.gen}` : m.workspaceId);

export function createRouter({ db, surfaces, origin, botsOn, allowed = () => false, watchAllowed = allowed, toolsAllowed = () => false, people = false, tools = null, commands = COMMANDS, presses = PRESSES, forms = FORMS }) {
  const help = `You can write:\n${commands.map((c) => c.help).join('\n')}\nThen message me, starting with the bot's name.`;
  const rows = async (sql, params) => (await db.query(sql, params)).rows;
  const link = async (m, accountSettings = false, tool = null) => (!linksHere(m) ? origin : createConnectLink(db, { origin, surface: m.surface, workspaceId: m.workspaceId, externalUserId: m.externalUserId, accountSettings, tool }));
  const bots = (userId) => rows('SELECT id, name, job, display_name, ready_at IS NOT NULL AS ready FROM bots WHERE user_id = $1 AND deleted_at IS NULL ORDER BY created_at, id', [userId]);
  const userOf = async (m, q = db) => (await q.query(`SELECT u.id, u.claude_signed_in, u.login_expired_at, u.sandbox_id, u.deleting_at FROM identities i JOIN users u ON u.id = i.user_id
    WHERE i.surface = $1 AND i.workspace_id = $2 AND i.external_user_id = $3`, [m.surface, m.workspaceId, m.externalUserId])).rows[0] ?? null;
  // What was decided about an event is written once, in the same statement as the run or chore it leads to. Until then a
  // repeated event is a new one; afterwards it starts nothing, whatever has changed since.
  const seen = async (m) => (await rows('SELECT answer FROM surface_events WHERE dedupe_key = $1', [m.dedupeKey]))[0] ?? null;
  /** True if this delivery decided: the event leads to an answer only. */
  async function first(m, answer = null, userId = null) {
    await db.query(`DELETE FROM surface_events WHERE user_id IS NOT NULL
      AND created_at < now() - CASE WHEN dedupe_key LIKE 'slack:event:%' OR dedupe_key LIKE 'rule:%' THEN interval '3 days' ELSE interval '1 day' END`);
    return (await rows('INSERT INTO surface_events (dedupe_key, answer, user_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING 1', [m.dedupeKey, answer, userId])).length > 0;
  }

  /** A one-to-one direct message to archie from the person's own linked identity: where an approval card may be sent later. Never a channel or a group. */
  async function rememberDm(m, user) {
    if (m.private !== true || m.via || m.botId) return;
    await db.query(`INSERT INTO owner_dms (user_id, surface, workspace_id, external_user_id, channel_id, app)
      SELECT user_id, surface, workspace_id, external_user_id, $5, $6 FROM identities WHERE user_id = $1 AND surface = $2 AND workspace_id = $3 AND external_user_id = $4
      ON CONFLICT (user_id, surface, workspace_id) DO UPDATE SET external_user_id = excluded.external_user_id, channel_id = excluded.channel_id, app = excluded.app,
        verif = CASE WHEN (owner_dms.external_user_id, owner_dms.channel_id, owner_dms.app) IS NOT DISTINCT FROM (excluded.external_user_id, excluded.channel_id, excluded.app) THEN owner_dms.verif ELSE gen_random_uuid() END, verified_at = now()`,
    [user.id, m.surface, m.workspaceId, m.externalUserId, m.channelId, String(surfaces[m.surface]?.appId ?? '')]);
  }

  /** What somebody who can't use archie now is told, whatever they wrote; null for everyone else. */
  const refusal = async (m) => (!botsOn ? CLOSED : !await allowed(m) ? invitedOnly(m) : null);

  /** m.threadId is a message of theirs that a bot answered: the conversation that one was in. Not found (it was somebody else's, or nobody's): one that begins there. */
  const conversationOf = async (m, user) => (await rows(`SELECT reply_to->>'threadId' AS id FROM runs WHERE user_id = $1 AND trigger_kind = 'message'
      AND reply_to->>'surface' = $2 AND reply_to->>'workspaceId' = $3 AND reply_to->>'channelId' = $4 AND reply_to->>'via' IS NOT DISTINCT FROM $5 AND reply_to->'react'->>'messageId' = $6
    ORDER BY created_at DESC LIMIT 1`, [user.id, m.surface, m.workspaceId, m.channelId, m.via ?? null, m.threadId]))[0]?.id ?? m.threadId;

  async function message(m) {
    if (await seen(m)) return {};
    const surface = surfaces[m.via ?? m.surface]; // via: a bot's own app, which answers
    const no = await refusal(m);
    if (m.botId && no) return {}; // a bot's own app says nothing to somebody who can't use it, wherever
    const user = no ? null : await userOf(m);
    /** Say it where they wrote, but so that only they see it. */
    const say = async (text) => {
      if (!await first(m, null, user?.id)) return {};
      return { later: (o) => (m.private ? surface.reply(m, text, o) : surface.whisper(m, text, o)) };
    };
    if (no) return { ...await say(no), refused: true };
    if (user?.deleting_at) return say(DELETING);
    const all = user ? await bots(user.id) : [];
    // A bot's own app answers its owner only: in a server others get nothing, so it can't be used to probe or spam.
    if (m.botId && !all.some((b) => b.id === m.botId)) return {}; // not theirs: no answer, no whisper, no link
    if (user) await rememberDm(m, user);
    const ready = all.filter((b) => b.ready);
    if ((!user?.claude_signed_in && !user?.login_expired_at) || !all.length) {
      if (!linksHere(m)) return say(`Your bots need something from you first. Open archie's page: ${origin}`);
      const url = await link(m); // before first(): if it fails, the event must still count as new when it is sent again
      if (!url) return say(DELETING);
      if (!await first(m, null, user?.id)) return {};
      const why = !user ? 'Hi, I\'m archie. To get started, connect your account and sign in to Claude here:'
        : !user.claude_signed_in ? 'You need to sign in to Claude (again) before your bots can work:' : 'You have no bots yet. Make your first one here:';
      return { later: async (o) => {
        // The link signs in whoever is logged in to Slack as this person, so it only ever goes to their own messages.
        await surface.dm(m, `${why}\n${url}\nIt works once, for 15 minutes, and only for you.`, o);
        if (!m.private && !surface.whispersByDm) {
          await o?.check?.();
          await surface.whisper(m, 'I sent you a direct message.', o);
        }
      } };
    }
    const chosen = m.botId ?? m.bot; // its own app, or picked where they wrote: no name needed, and the text is theirs as it is
    if (!ready.length || (chosen && !ready.some((b) => b.id === chosen))) return say('Your bot isn\'t ready yet. Give it a minute, or finish making it with /archie new.');

    const [, word = '', rest = ''] = chosen ? [] : /^(\S+)\s*([\s\S]*)$/.exec(m.text) ?? [];
    const named = chosen ? null : ready.find((b) => b.name === word.replace(/^@/, '').replace(/[:,]$/, '').toLowerCase());
    // Naming a bot that is still being set up is not "no name": it must not go to a different bot.
    const unfinished = !chosen && !named && m.private !== true ? all.find((b) => !b.ready && b.name === word.replace(/^@/, '').replace(/[:,]$/, '').toLowerCase()) : null;
    if (unfinished) return say(`${unfinished.name} isn't ready yet. Give it a minute, or finish making it with /archie new.`);
    if (m.follows) m = { ...m, threadId: await conversationOf(m, user) };
    let bot = named;
    if (chosen) bot = ready.find((b) => b.id === chosen);
    if (!bot && !chosen) {
      const [t] = await rows('SELECT bot_id FROM threads WHERE surface = $1 AND workspace_id = $2 AND channel_id = $3 AND thread_id = $4 AND user_id = $5',
        [m.surface, here(m), m.channelId, m.threadId, user.id]);
      bot = ready.find((b) => b.id === t?.bot_id);
      // A fresh message in a channel that names nobody, from someone who has just been talking to one of their bots there:
      // the same bot, for ten minutes. Never for a reply to some other message, and a name always wins.
      if (!bot && m.private !== true && !m.inReply) {
        // By when each message was accepted (a run's creation), not by when a bot finished: a slow answer must not renew or change it.
        const [last] = await rows(`SELECT bot_id FROM runs WHERE user_id = $1 AND trigger_kind = 'message' AND created_at > now() - interval '10 minutes'
          AND reply_to->>'surface' = $2 AND reply_to->>'workspaceId' = $3 AND reply_to->>'channelId' = $4 AND reply_to->>'via' IS NULL
          ORDER BY created_at DESC, id DESC LIMIT 1`, [user.id, m.surface, here(m), m.channelId]);
        bot = ready.find((b) => b.id === last?.bot_id);
      }
      bot ??= ready.length === 1 ? ready[0] : null;
    }
    if (!bot) return say(`Which bot? Start your message with its name: ${ready.map((b) => b.name).join(', ')}.`);
    const text = named ? rest : m.text;
    const files = m.files?.length ? m.files : null;
    if (!text && !files) return say(`What should ${bot.name} do? Write it after the name.`);
    // Only that word, while it works on something they asked right there: in that conversation if it is a reply, else anywhere in that channel. Otherwise it is a message like any other.
    if (!files && /^\s*stop\s*[.!]*\s*$/i.test(text) && await db.transaction(async (tx) => {
      // With the event, so that one sent again never stops what comes next.
      if (!(await tx.query('INSERT INTO surface_events (dedupe_key, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING 1', [m.dedupeKey, user.id])).rows.length) return true;
      if (await askStop(tx, { userId: user.id, botId: bot.id, at: { ...m, threadId: m.inReply ? m.threadId : null } })) return true;
      await tx.query('DELETE FROM surface_events WHERE dedupe_key = $1', [m.dedupeKey]);
      return false;
    })) return {}; // the worker says so once it has stopped

    // Wait for any earlier admission by this user. The next statement takes a fresh snapshot
    // under READ COMMITTED, and event, run and thread are still written atomically.
    const made = await db.transaction(async (tx) => {
      const active = await tx.query('SELECT paused_at FROM users WHERE id = $1 AND deleting_at IS NULL FOR NO KEY UPDATE', [user.id]);
      if (!active.rows.length) return [];
      if (active.rows[0].paused_at) return null;
      return (await tx.query(
        `WITH event AS (INSERT INTO surface_events (dedupe_key, user_id) VALUES ($5, $1) ON CONFLICT DO NOTHING RETURNING 1),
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
        [user.id, bot.id, JSON.stringify({ kind: 'message', text, ...(files && { files }) }),
          JSON.stringify({ surface: m.surface, workspaceId: m.workspaceId, channelId: m.channelId, threadId: m.threadId, externalUserId: m.externalUserId, ...(m.private === true ? { private: true } : {}), ...(m.react ? { react: m.react } : {}), ...(m.answers ? { answers: m.answers } : {}), ...(m.via ? { via: m.via, botId: m.botId, gen: m.gen, userId: m.userId } : {}) }), m.dedupeKey, MAX_QUEUED,
          m.surface, here(m), m.channelId, m.threadId])).rows;
    });
    if (!made) return say(`Your bots are paused. Press “Turn bots back on” ${linksHere(m) ? `on archie's page (${origin})` : 'in the menu'}, then ask again.`);
    if (!made.length || made[0].runs) return {}; // another delivery decided, or it is queued
    const full = 'Your bots have a lot waiting already. Try again when they have caught up.';
    return { later: (o) => (m.private ? surface.reply(m, full, o) : surface.whisper(m, full, o)) };
  }

  const linkAnswer = async (m) => {
    if (!linksHere(m)) return { answer: `You do that on archie's page: ${origin}` };
    const url = await link(m);
    return { answer: url ? `First connect your account and sign in to Claude here:\n${url}\nIt works once, for 15 minutes, and only for you.` : DELETING };
  };
  /** The command somebody typed, and what they wrote after it. */
  const commandOf = (text) => {
    const [, verb = '', args = ''] = /^(\S+)\s*([\s\S]*)$/.exec(text) ?? [];
    return { asked: commands.find((c) => c.name === verb || c.aliases?.includes(verb)), args };
  };
  const tellOf = (m) => JSON.stringify({ surface: m.surface, workspaceId: m.workspaceId, externalUserId: m.externalUserId });
  /** Keeps what was decided, and the job it leads to, in one statement. True if this delivery decided. */
  const keep = async (m, userId, answer, chore) => (chore ? (await rows(
    `WITH active AS (SELECT id FROM users WHERE id = $3 AND deleting_at IS NULL FOR SHARE),
        event AS (INSERT INTO surface_events (dedupe_key, answer, user_id) SELECT $1, $2, id FROM active ON CONFLICT DO NOTHING RETURNING 1)
         INSERT INTO chores (user_id, kind, args, tell) SELECT $3, $4, $5::jsonb, $6::jsonb FROM event RETURNING 1`,
    [m.dedupeKey, answer, userId, chore.kind, JSON.stringify(chore.args), tellOf(m)])).length > 0
    : first(m, answer, userId));
  async function command(m) {
    // Also for one sent again: what it was answered then may not be for them any more.
    const { asked, args } = commandOf(m.text);
    const no = asked?.availableWhenClosed ? (!await allowed(m) ? invitedOnly(m) : null) : await refusal(m);
    if (no) { await first(m, no); return { answer: no, refused: true }; }
    if (asked?.name === 'watch' && !await watchAllowed(m)) return { answer: "Watches aren't open yet." };
    if (['connect', 'tools'].includes(asked?.name) && !await toolsAllowed(m)) return { answer: NOT_OPEN };
    const user = await userOf(m);
    if (user?.deleting_at) return { answer: DELETING };
    const { answer, chore, secret, form, change } = await seen(m) ? {} : await decide(m, user, asked, args);
    if (form) return { form }; // nothing is kept: opening it changes nothing
    if (change) { // with the delivery, or not at all
      const done = await saved(m, user.id, asked, change);
      if (done) return done;
    }
    const userId = user?.id ?? null;
    if (answer) {
      // Links aren't stored: they let someone in. A repeated command gets a new one.
      if (await keep(m, userId, secret ? null : answer, chore)) return { answer };
    }
    const before = await seen(m);
    if (before?.answer) return { answer: before.answer };
    if (asked?.privateLink && user) return { answer: (await decide(m, user, asked, args)).answer };
    return linkAnswer(m);
  }
  const canOpen = (m) => surfaces[m.surface]?.opens?.(m) === true;
  /** What a command leads to. */
  async function decide(m, user, asked, args) {
    if (!asked) return { answer: help };
    if (!user || (!user.sandbox_id && asked.needsMachine !== false) || (asked.privateLink && !linksHere(m))) return { ...await linkAnswer(m), secret: true };
    return asked.run({ user, args, bots: await bots(user.id), db, requestId: m.dedupeKey, origin, connect: (accountSettings) => link(m, accountSettings), canOpen: canOpen(m), surface: m.surface, tools });
  }

  /**
   * What a form (or a command: change) changes here, whole or not at all: whoever sent it may still do that when it is saved (taking them off a list waits for this, or this for
   * that), and the delivery is kept with it, so one that comes again never saves over what was changed since. null: another delivery of it was first.
   */
  async function saved(m, userId, asked, save) {
    const again = new Error('delivered before');
    return db.transaction(async (tx) => {
      if (!await allowed(m, tx)) return { answer: invitedOnly(m), refused: true };
      if (asked.connects && !await toolsAllowed(m, tx)) return { answer: NOT_OPEN };
      if ((await userOf(m, tx))?.id !== userId) return { answer: STALE };
      const { answer, chore } = await save(tx);
      const { rows: [kept] } = await tx.query('INSERT INTO surface_events (dedupe_key, answer, user_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING 1', [m.dedupeKey, answer, userId]);
      if (!kept) throw again; // and what it saved is undone
      if (chore) await tx.query('INSERT INTO chores (user_id, kind, args, tell) VALUES ($1, $2, $3::jsonb, $4::jsonb)', [userId, chore.kind, JSON.stringify(chore.args), tellOf(m)]);
      return { answer };
    }).catch((err) => { if (err === again) return null; throw err; });
  }

  /** A form somebody filled in and sent. Who they are and whose bot it is, is looked up again: what comes with it is only words. */
  async function form(m) {
    const no = await refusal(m);
    if (no) return { answer: no, refused: true };
    const asked = forms.find((f) => f.handles(m.form));
    const user = asked ? await userOf(m) : null;
    if (!user) return { answer: STALE };
    if (user.deleting_at) return { answer: DELETING };
    if (asked.connects && !await toolsAllowed(m)) return { answer: NOT_OPEN };
    // The button under the answer is never kept: it lets someone in. A form sent again gets a new one.
    const linked = async (said) => {
      const to = said.answer ? await asked.link?.({ user, id: m.form, values: m.values, bots: await bots(user.id), db, tools, answer: said.answer }) : null;
      const url = to && await link(m, false, to.tool);
      return url ? { ...said, link: { label: to.label, url } } : said;
    };
    const before = await seen(m);
    if (before) return linked({ answer: before.answer });
    const { answer, errors, chore, save } = await asked.submit({ user, id: m.form, values: m.values, bots: await bots(user.id), db, tools, surface: m.surface, workspaceId: m.workspaceId, actor: m.externalUserId });
    if (errors) return { answer, errors }; // not kept: it can be put right and sent again
    if (save) {
      const done = await saved(m, user.id, asked, save) ?? { answer: (await seen(m))?.answer ?? DELETING };
      return done.answer === DELETING || done.refused || [NOT_OPEN, STALE].includes(done.answer) ? done : linked(done);
    }
    if (await keep(m, user.id, answer, chore)) return linked({ answer });
    return { answer: (await seen(m))?.answer ?? DELETING };
  }

  /** Whoever may not press gets no answer. Done once, even when it fails: the person can press again. */
  async function press(m) {
    const asked = presses.find((p) => p.handles(m.action));
    const user = asked && !await refusal(m) ? await userOf(m) : null;
    if (!user) return {};
    if (user.deleting_at) return { later: (o) => surfaces[m.surface].dm(m, DELETING, o) };
    const o = { user, action: m.action, message: m.message, surface: m.surface, workspaceId: m.workspaceId, actor: m.externalUserId, db };
    if (opens(m)) { const form = await asked.form(o); return form ? { form } : {}; } // nothing is kept: opening it changes nothing
    if (!await first(m, null, user.id)) return {};
    const text = await asked.run(o);
    return text ? { later: (o) => surfaces[m.surface].edit(m.message, text, o) } : {};
  }

  /**
   * A button in a channel whose answer only who pressed it is shown (Press.aside). null: it isn't one. Anybody in that channel can press it, so whoever it isn't for is told the
   * same as when there is nothing, and that is all.
   * later: it decides something, and does so only when this is called, after the service was told that we have it. What it gives goes in place of what was pressed,
   * or beside it with alone: it was not theirs.
   * Showing is the last thing that is waited for before it is sent: the database looks at everything in the moment it gives the card, the list of people too.
   * now: it only shows something. Called when nothing else is waited for before that is sent.
   * @returns {Promise<{ now: () => Promise<{ text: string, buttons?: object[], alone?: boolean }> }|{ later: () => Promise<{ text: string, alone?: boolean }> }|null>}
   */
  async function aside(m) {
    const asked = m.kind === 'press' && presses.find((p) => p.aside?.handles(m.action))?.aside;
    if (!asked) return null;
    const show = async () => {
      const user = await refusal(m) ? null : await userOf(m);
      const shown = user && !user.deleting_at && await asked.show({ user, action: m.action, surface: m.surface, workspaceId: m.workspaceId, actor: m.externalUserId, via: m.via, gen: m.gen, db });
      return shown || { text: NOT_YOURS, alone: true };
    };
    return asked.decides(m.action) ? { later: show } : { now: show };
  }

  /**
   * Where there are no slash commands to type, a one-to-one direct message can still ask for one: "/archie sign-in",
   * "archie sign-in" or "/sign-in", and the bare words connect and sign-in. It is answered like the command, and only
   * there, so a link never goes to a channel. A bot's own app, and any other text, is an ordinary message.
   */
  const asCommand = (m) => {
    if (m.kind !== 'message' || m.private !== true || m.via || m.botId) return null;
    const found = /^\s*(?:\/?archie\s+\/?|\/)([\w-]+)\b\s*([\s\S]*)$/i.exec(m.text) ?? /^\s*(connect|sign-?in)\s*[.!]?\s*$/i.exec(m.text);
    if (!found) return null;
    const verb = found[1].toLowerCase().replace(/^signin$/, 'sign-in');
    if (!commands.some((c) => c.name === verb || c.aliases?.includes(verb))) return null;
    return { ...m, kind: 'command', text: `${verb} ${found[2] ?? ''}`.trim() };
  };
  /** The owner's own commands (commands/people.js), as a command or typed in their direct message. null for anything and anybody else. */
  async function ownersCommand(m) {
    const typed = m.kind === 'message';
    if (!people || (typed ? m.private !== true || m.via || m.botId : m.kind !== 'command')) return null;
    const asked = peopleAsked(typed ? /^\s*(?:\/?archie\s+\/?|\/)([\s\S]*)$/i.exec(m.text)?.[1] ?? '' : m.text, m.surface);
    if (!asked || await refusal(m) || (typed && await seen(m))) return null;
    if (typed) {
      const user = await userOf(m);
      if (!user || user.deleting_at) return null;
      await rememberDm(m, user);
    }
    const answer = await proposePeople({ db, origin, m, asked });
    if (!answer || !typed) return answer && { answer };
    return await first(m) ? { later: (o) => surfaces[m.surface].reply(m, answer, o) } : {};
  }
  async function decided(incoming) {
    const owners = await ownersCommand(incoming);
    if (owners) return owners;
    const typed = asCommand(incoming);
    if (!typed) return ({ command, press, message, form })[incoming.kind](incoming);
    const { answer, refused } = await command(typed);
    return answer ? { later: (o) => surfaces[incoming.surface].reply(incoming, answer, o), refused } : {};
  }
  /**
   * answer: for a command, shown to that person only. later: something to send after the request is answered. check: throws once they may not
   * use archie any more; asked before anything is sent and before each new try. What somebody is refused with goes out without it.
   * form: a form to open in answer to this command or press, only when opens() said so for it. errors: with the answer to a form that was sent, what is wrong with which field.
   * link: a button under the answer to a form.
   * @returns {Promise<{ answer?: string, link?: { label: string, url: string }, errors?: Record<string, string>, form?: import('./forms/index.js').Form, later?: () => Promise<unknown>, check?: () => Promise<void> }>}
   */
  const route = async (incoming) => {
    const { answer, errors, link: button, form: opened, later, refused } = await decided(incoming);
    if (refused) return { ...(answer ? { answer } : {}), ...(later ? { later } : {}) };
    if (opened) return await allowed(incoming) ? { form: opened } : { answer: invitedOnly(incoming) };
    if (!answer && !later) return {};
    const check = async () => { if (!await allowed(incoming)) throw new Error('not invited'); };
    if (answer) return await allowed(incoming) ? { answer, ...(errors ? { errors } : {}), ...(button ? { link: button } : {}), check } : { answer: invitedOnly(incoming) };
    return { check, later: async () => { await check(); return later({ check }); } };
  };
  /** Is this a command or a button that opens a form, where one can be opened? It can't be answered with "we have it" first. */
  const opens = (m) => (m.kind === 'command' ? commandOf(m.text).asked?.opensForm === true : m.kind === 'press' && presses.find((p) => p.handles(m.action))?.opensForm?.(m.action) === true) && canOpen(m);
  return Object.assign(route, { opens, aside });
}
