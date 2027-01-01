// Other people talking to a bot in a Discord server or a Slack channel, when its owner lets them (packages/db/src/guests.js takes their messages in). A lane of its own:
// no run, no thread, no session, no steps and none of the owner's notices. Each message gets one answer made without tools, but those the owner lets others use (bots.guest_tools)
// (provisioner.guestReply), or nothing: whatever goes wrong, nobody else is told about the owner's sign-in, plan or machine.
import { randomUUID } from 'node:crypto';
import { dbError, GUEST_TOOL_HOSTS, USE_LIMITS, whyOf } from '@archie/db';
import { EXAMPLES } from './examples.js';
import { botSince, channelOf, keep, RECALL, threadOf } from './talk.js';
import { answerWithChannels, channelReader } from './channels.js';
import { createAskedReminders, takeReminder } from './asked-reminders.js';

const MAX_ANSWER = 1800; // one message
const EARLIER = 4; // earlier messages of the same conversation that go with a new one, with their answers
/** Where the owner's switch is, by the service the message came in by. */
const SWITCH = { discord: ['bot_discord_apps', 'a.guests'], slack: ['bot_slack_apps', 'a.channels AND a.guests'] };
const STALE = "interval '5 minutes'"; // nobody waits for longer in a channel

/** Was the owner asked about a tool of their own for this answer, or is it marked (a tool may have helped, or the bot was told of another channel)? Then what it says may come from there. */
const ASKED = '(from_tools OR EXISTS (SELECT 1 FROM tool_approvals t WHERE t.guest_id = guest_messages.id))';

/**
 * @param {object} o
 * @param {(sql: string, params?: unknown[]) => Promise<object[]>} o.rows
 * @param {object} o.provisioner
 * @param {(to: object) => Promise<object|undefined>} o.surfaceOf   own-surfaces.js
 * @param {(userId: string) => Promise<boolean>} o.invited   may the owner still use archie?
 * @param {ReturnType<typeof import('@archie/connectors').createGrants>|null} [o.grants]   for a tool of the owner's own (linear), which others only reach through the relay. null: it is off, and so are those
 * @param {ReturnType<typeof import('./talk.js').createTalk>} o.talk   what was said in that channel lately
 * @param {string} o.LEASE   until when a claim taken now holds, in SQL
 */
export function createGuests({ rows, provisioner, surfaceOf, invited, talk, grants = null, LEASE, log }) {
  const asked = createAskedReminders({ rows, provisioner, log });
  /** The bot, only while its owner lets others talk to it, through the installation the message came in by, and since then without a break, and neither is silent there nor answers its owner alone. */
  const botOf = async (g) => {
    const [table, on] = SWITCH[g.reply_to.via?.startsWith('slack:') ? 'slack' : 'discord'];
    return (await rows(
    `SELECT b.name, b.display_name AS "displayName", b.personality, b.greeting, b.job, CASE WHEN b.no_web THEN array_remove(b.guest_tools, 'web_search') ELSE b.guest_tools END AS tools, b.guest_tools_rev AS "toolsRev", b.guest_reminders AS reminders, ${EXAMPLES} FROM ${table} a
       JOIN bots b ON b.id = a.bot_id AND b.deleted_at IS NULL JOIN users u ON u.id = a.user_id AND u.deleting_at IS NULL AND u.paused_at IS NULL
     WHERE a.bot_id = $1 AND a.user_id = $2 AND a.version = $3 AND a.status = 'ok' AND ${on} AND a.guests_rev = $4 AND NOT quiet_there($5::jsonb) AND only_there($5::jsonb) IS DISTINCT FROM 'owner'`, [g.bot_id, g.user_id, g.gen, g.guests_rev, JSON.stringify(g.reply_to)]))[0] ?? null;
  };

  /** Is it still to be answered? One that was given a tool isn't once the owner turned a tool off, also when it is on again. Asked while Claude works too (wanted), which ends that. */
  const still = async (g) => { const now = await botOf(g); return !!now && (g.toolsRev === undefined || g.toolsRev === now.toolsRev); };

  /** They reply to an answer in a channel, and threadId is the message that was for: the conversation that one was in, somebody else's or the owner's. Kept, for the next reply. */
  const conversationOf = async (g, claim) => (await rows(`UPDATE guest_messages g SET reply_to = jsonb_set(g.reply_to, '{threadId}', to_jsonb(coalesce(
      (SELECT o.reply_to->>'threadId' FROM guest_messages o WHERE o.bot_id = g.bot_id AND o.id <> g.id AND o.reply_to->>'channelId' = $3 AND o.reply_to->>'via' IS NOT DISTINCT FROM $4 AND o.reply_to->'react'->>'messageId' = $5 LIMIT 1),
      (SELECT r.reply_to->>'threadId' FROM runs r WHERE r.user_id = g.user_id AND r.bot_id = g.bot_id AND r.trigger_kind = 'message' AND r.reply_to->>'channelId' = $3 AND r.reply_to->>'via' IS NOT DISTINCT FROM $4 AND r.reply_to->'react'->>'messageId' = $5 LIMIT 1),
      $5::text))) - 'follows'
    WHERE g.id = $1 AND g.claim_id = $2 RETURNING g.reply_to->>'threadId' AS id`, [g.id, claim.id, g.reply_to.channelId, g.reply_to.via ?? null, g.reply_to.threadId]))[0]?.id ?? g.reply_to.threadId;

  async function answer(g, claim) {
    let status = 'failed';
    let said = null;
    let why = null; // a word for the owner's page (packages/db/src/quiet.js)
    let stop = null;
    let era = null;
    let derived = false; // from something its owner's tools may have helped with
    let reader = null;
    const check = async () => { await claim.check(); if (!await still(g)) throw Object.assign(new Error('switched off'), { refused: true }); };
    try {
      era = await talk.era(g.bot_id);
      const { toolsRev, reminders, ...bot } = await botOf(g) ?? {};
      const surface = bot.name && await surfaceOf(g.reply_to);
      if (!surface || await surface.placed?.(g.reply_to) === false) { status = 'dropped'; return; } // before anything there is read, and before Claude
      if (!grants) bot.tools = bot.tools.filter((t) => !Object.hasOwn(GUEST_TOOL_HOSTS, t));
      if (bot.tools.length) g.toolsRev = toolsRev;
      stop = await surface.working?.(g.reply_to, { check, last: check }).catch(() => null);
      if (g.reply_to.follows) g.reply_to.threadId = await conversationOf(g, claim);
      // Only what others wrote to this bot in this same conversation, and what it answered them there.
      const earlier = (await rows(
        `SELECT guest, text, answer, ${ASKED} AS private FROM guest_messages WHERE bot_id = $1 AND gen = $2 AND guests_rev = $6 AND status = 'done' AND id <> $3 AND created_at > greatest(now() - interval '1 hour', $8::timestamptz)
           AND reply_to->>'channelId' = $4 AND reply_to->>'threadId' = $5 AND reply_to->>'via' IS NOT DISTINCT FROM $7 ORDER BY created_at DESC LIMIT ${EARLIER}`,
        [g.bot_id, g.gen, g.id, g.reply_to.channelId, g.reply_to.threadId, g.guests_rev, g.reply_to.via ?? null, era])).reverse();
      // Slack sends nothing of the thread with a message, so what the bot said there is looked up. Without it they still get an answer.
      const heard = (text) => earlier.some((e) => e.answer?.trim() === text);
      const words = await surface.saidThere?.(g.reply_to, heard, { check }).catch((err) => { log('could not read what the bot said in a thread', { id: g.id, ...dbError(err) }); });
      if (words) g.reply_to.answered = words;
      // And from before that, or beside it in the same channel: whoever talked to the bot there, its owner too. Never anything from anywhere else.
      const lately = (await talk.recall({ botId: g.bot_id, place: channelOf(g.reply_to) }, RECALL.others)).filter((e) => !earlier.some((x) => x.guest === e.who && keep(x.text) === e.said && keep(x.answer) === e.answer));
      const people = [...new Set([...lately.filter((e) => e.said).map((e) => e.who), ...earlier.map((e) => e.guest), g.guest])];
      const who = (id) => `person ${people.indexOf(id) + 1}`;
      const remembered = lately.map((e) => ({ at: e.at.toISOString().slice(0, 16), ...(e.said && { from: who(e.who), text: e.said }), answer: e.answer, ...(e.tools && { private: true }) }));
      const before = earlier.map((e) => ({ from: who(e.guest), text: e.text, answer: e.answer, ...(e.private && { private: true }) }));
      // Other channels, where the owner lets the bot read them: only those this very person can read too.
      reader = await channelReader({ rows, surface, run: g, to: { ...g.reply_to, externalUserId: g.guest }, claim: { check }, log: (err) => log('channels not read', { id: g.id, ...dbError(err) }) });
      // They reply to something the bot said when it joined in, or to its owner: that isn't in this table, and everybody there can read it.
      const { answered } = g.reply_to;
      if (answered && !earlier.some((e) => e.answer?.trim() === answered) && !lately.some((e) => e.answer.trim() === keep(answered).trim())) {
        const hidden = await talk.fromTools({ botId: g.bot_id, place: channelOf(g.reply_to), answer: answered });
        before.push({ answer: answered, ...(hidden && { private: true }) });
      }
      // One that can only search isn't given those (guestReply), so its answer can't come from them.
      derived = [...remembered, ...before].some((e) => e.private) && (!bot.tools.includes('web_search') || bot.tools.includes('linear'));
      const ask = ({ noTools, ...more } = {}) => provisioner.guestReply(g.user_id, g.bot_id, {
        id: g.id, usedFor: 'guest', bot: noTools ? { ...bot, tools: [] } : bot, ...(remembered.length && { remembered }), earlier: before, message: { from: who(g.guest), text: g.text }, claim: check, signal: claim.signal, ...(reminders && { reminders }),
        ...(grants && { grants: {
          mint: async (connectionId) => (await grants.mintForGuest({ userId: g.user_id, botId: g.bot_id, guestId: g.id, connectionId, claimId: claim.id, rev: toolsRev }))?.token ?? null,
          revoke: () => grants.revokeGuest(g.id, claim.id),
          waited: () => grants.guestWaitedMs(g.id, claim.id),
        } }),
        ...more,
      });
      const out = reader ? await answerWithChannels(reader, ask) : await ask();
      if (!out.ok) { why = whyOf(out.reason); log('no answer for somebody else', { id: g.id, reason: out.reason, ...(out.detail && { detail: out.detail }) }); return; }
      const taken = reminders ? takeReminder(out.reply) : { asked: false, text: out.reply };
      // What was set or cancelled is archie's to say, under the bot's words, and always whole.
      const changed = taken.asked ? await asked.handle(g, { check, signal: claim.signal, earlier: earlier.filter((e) => e.guest === g.guest).map((e) => e.text) }) : '';
      const room = MAX_ANSWER - (changed && changed.length + 2);
      const text = [taken.text.length > room ? `${taken.text.slice(0, room - 1).trimEnd()}…` : taken.text, changed].filter(Boolean).join('\n\n');
      await stop?.();
      stop = null;
      await surface.reply(g.reply_to, text, { last: reader?.looked ? () => reader.still() : check, single: true });
      said = text;
      status = 'done';
    } catch (err) {
      log('message from somebody else not answered', { id: g.id, ...dbError(err) });
    } finally {
      await stop?.().catch(() => {});
      // What it was told of another channel stays out of what is remembered here, and the answer is marked for the next ones in this conversation.
      await rows(`WITH done AS (UPDATE guest_messages SET status = $3, answer = $4, why = $5, from_tools = $10 OR ${ASKED}, claim_id = NULL, lease_until = NULL WHERE id = $1 AND claim_id = $2 AND status = 'running'
          RETURNING user_id, bot_id, guest, reply_to, status, from_tools), since AS (${botSince('(SELECT bot_id FROM done)', '$11')}),
        counted AS (INSERT INTO guest_days AS d (user_id, bot_id, day, surface, guest) SELECT user_id, bot_id, (now() AT TIME ZONE 'UTC')::date, CASE WHEN reply_to->>'via' LIKE 'slack:%' THEN 'slack' ELSE 'discord' END, guest FROM done WHERE status = 'done'
          ON CONFLICT (bot_id, day, surface, guest) DO UPDATE SET answers = d.answers + 1)
        INSERT INTO talk (user_id, bot_id, place, thread, who, said, answer, tools)
          SELECT user_id, bot_id, $6, $7, guest, $8, $9, from_tools FROM done JOIN since ON since.id = done.bot_id WHERE $9::text IS NOT NULL AND $6::text IS NOT NULL`,
      [g.id, claim.id, status, said, why, channelOf(g.reply_to), threadOf(g.reply_to), keep(g.text), reader?.looked ? null : keep(said), derived || !!reader?.looked, era]);
    }
  }

  let sweptAt = 0;
  return {
    answer,
    wanted: async (g) => await invited(g.user_id) && await still(g),
    /** One at a time for each owner (a unique index sees to it across workers). */
    async take() {
      return (await rows(
        `UPDATE guest_messages SET status = 'running', claim_id = $1, lease_until = ${LEASE} WHERE id = (
           SELECT g.id FROM guest_messages g WHERE g.status = 'queued' AND NOT EXISTS (SELECT 1 FROM guest_messages o WHERE o.user_id = g.user_id AND o.status = 'running')
           ORDER BY g.created_at, g.id LIMIT 1 FOR UPDATE SKIP LOCKED)
         RETURNING id, user_id, bot_id, gen, guests_rev, guest, reply_to, text, claim_id`, [randomUUID()]).catch((err) => { if (err.code === '23505') return []; throw err; }))[0] ?? null;
    },
    /** What waited too long or lost its worker gets no answer. What the sandbox may still run is on record there, and is ended before anything else of that bot. */
    async tidy() {
      await rows(`UPDATE guest_messages SET status = 'dropped', claim_id = NULL, lease_until = NULL WHERE (status = 'queued' AND created_at < now() - ${STALE}) OR (status = 'running' AND lease_until < now())`);
      if (Date.now() < sweptAt) return;
      sweptAt = Date.now() + 10 * 60_000;
      await rows("DELETE FROM guest_messages WHERE status <> 'running' AND created_at < now() - interval '1 day'"); // the limits count one day back
      await rows(`DELETE FROM guest_days WHERE day <= (now() AT TIME ZONE 'UTC')::date - ${USE_LIMITS.days}`);
    },
  };
}
