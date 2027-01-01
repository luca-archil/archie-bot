// A bot with its own app joining in on a conversation nobody asked it into, when its owner lets it (packages/db/src/joins.js says when it may take
// a look). Like an answer to somebody else (guests.js): no run, thread, session or tools, and silence whatever goes wrong. The channel is
// read once, right before Claude is asked. Nothing of it is kept or logged. What the bot said is kept for that channel (talk.js), and what was said with it there goes along.
import { randomUUID } from 'node:crypto';
import { split } from '@archie/core';
import { dbError, whyOf } from '@archie/db';
import { UNASKED } from '@archie/discord';
import { EXAMPLES } from './examples.js';
import { botSince, channelOf, keep, RECALL, threadOf } from './talk.js';

const MAX_WORDS = 1800; // one message
/** Where the owner's switch is, by the service the people were heard in. */
const SWITCH = { discord: ['bot_discord_apps', 'a.joins'], slack: ['bot_slack_apps', 'a.channels AND a.joins'] };
const STALE = "interval '5 minutes'"; // the conversation has moved on
/** Under everything it says unasked, so that people know it reads along and whose doing it is. */
export { UNASKED };

/** @param {object} o   as for createGuests */
export function createJoins({ rows, provisioner, surfaceOf, invited, talk, LEASE, log }) {
  /** The bot, only while its owner lets it join in (through the installation that heard the people, and since then without a break) and their Claude plan can be used: the same as discord_join_look and slack_join_look ask, and isn't silent there or kept from joining in. */
  const botOf = async (j) => {
    const [table, on] = SWITCH[j.reply_to.via?.startsWith('slack:') ? 'slack' : 'discord'];
    return (await rows(
    `SELECT b.name, b.display_name AS "displayName", b.personality, b.greeting, b.job, a.joins_level AS "joinsLevel", ${EXAMPLES} FROM ${table} a
       JOIN bots b ON b.id = a.bot_id AND b.deleted_at IS NULL JOIN users u ON u.id = a.user_id AND u.deleting_at IS NULL AND u.paused_at IS NULL
     WHERE a.bot_id = $1 AND a.user_id = $2 AND a.version = $3 AND a.status = 'ok' AND ${on} AND a.joins_rev = $4 AND NOT quiet_there($5::jsonb) AND only_there($5::jsonb) IS NULL
       AND u.claude_signed_in AND u.login_expired_at IS NULL AND (u.limited_until IS NULL OR u.limited_until <= now())`, [j.bot_id, j.user_id, j.gen, j.joins_rev, JSON.stringify(j.reply_to)]))[0] ?? null;
  };

  async function look(j, claim) {
    let status = 'failed';
    let spoke = false;
    let said = null;
    let era = null;
    let derived = false; // from something the owner's tools may have helped with
    let why = null; // a word for the owner's page (packages/db/src/quiet.js)
    const check = async () => { await claim.check(); if (!await botOf(j)) throw Object.assign(new Error('no longer allowed'), { refused: true }); };
    try {
      era = await talk.era(j.bot_id);
      const bot = await botOf(j);
      const surface = bot && await surfaceOf(j.reply_to);
      if (await surface?.placed?.(j.reply_to) === false) { status = 'dropped'; return; } // before anything there is read
      const heard = await surface?.listenIn?.(j.reply_to, { check, last: check });
      if (!heard) { status = 'dropped'; why = surface ? 'unread' : null; return; }
      // Right before Claude gets the words, and before every try to answer them: may the app still read them there? The owner's switch is asked last.
      // Its no means that nothing was said: after a try that may have come through, there is no other.
      const ready = async () => {
        try { await heard.ready(); } catch (err) { if (err.refused) { spoke = false; why = 'unread'; } throw err; }
        try { await check(); } catch (err) { if (err.refused) spoke = false; throw err; }
      };
      const lately = await talk.recall({ botId: j.bot_id, place: channelOf(j.reply_to) }, RECALL.others);
      derived = lately.some((e) => e.tools);
      const people = [...new Set(lately.filter((e) => e.said).map((e) => e.who))];
      const remembered = lately.map((e) => ({ at: e.at.toISOString().slice(0, 16), ...(e.said && { from: `person ${people.indexOf(e.who) + 1}`, text: e.said }), answer: e.answer }));
      const out = await provisioner.guestReply(j.user_id, j.bot_id, { id: j.id, usedFor: 'join', bot, ...(remembered.length && { remembered }), chat: heard.chat, claim: check, ready, signal: claim.signal });
      if (!out.ok) {
        why = whyOf(out.reason);
        if (out.reason === 'quiet') status = 'done';
        else log('did not join in', { id: j.id, reason: out.reason, ...(out.detail && { detail: out.detail }) });
        return;
      }
      spoke = true; // from here on it may have been said, so it counts as if it was
      const text = out.reply.length > MAX_WORDS ? `${split(out.reply, MAX_WORDS - 1)[0]}…` : out.reply;
      await surface.reply(heard.to, text, { last: ready, small: UNASKED });
      said = text;
      status = 'done';
    } catch (err) {
      log('did not join in', { id: j.id, ...dbError(err) });
    } finally {
      await rows(`WITH done AS (UPDATE join_looks SET status = $3, spoke_at = CASE WHEN $4 THEN now() END, why = $5, claim_id = NULL, lease_until = NULL WHERE id = $1 AND claim_id = $2 AND status = 'running' RETURNING user_id, bot_id),
          since AS (${botSince('(SELECT bot_id FROM done)', '$9')})
        -- tooled: what it read in the channel can hold anything it ever said there.
        INSERT INTO talk (user_id, bot_id, place, thread, answer, tools) SELECT user_id, bot_id, $6, $7, $8, $10 OR since.tooled FROM done JOIN since ON since.id = done.bot_id WHERE $8::text IS NOT NULL AND $6::text IS NOT NULL`,
      [j.id, claim.id, status, spoke, why, channelOf(j.reply_to), threadOf(j.reply_to), keep(said), era, derived]);
    }
  }

  let sweptAt = 0;
  return {
    look,
    wanted: async (j) => await invited(j.user_id) && !!await botOf(j),
    /** One at a time for each owner, and not while one of their bots answers somebody. */
    async take() {
      return (await rows(
        `UPDATE join_looks SET status = 'running', claim_id = $1, lease_until = ${LEASE} WHERE id = (
           SELECT j.id FROM join_looks j WHERE j.status = 'queued' AND j.due_at <= now()
             AND NOT EXISTS (SELECT 1 FROM join_looks o WHERE o.user_id = j.user_id AND o.status = 'running')
             AND NOT EXISTS (SELECT 1 FROM guest_messages g WHERE g.user_id = j.user_id AND g.status IN ('queued', 'running'))
           ORDER BY j.due_at, j.id LIMIT 1 FOR UPDATE SKIP LOCKED)
         RETURNING id, user_id, bot_id, gen, joins_rev, reply_to, claim_id`, [randomUUID()]).catch((err) => { if (err.code === '23505') return []; throw err; }))[0] ?? null;
    },
    async tidy() {
      await rows(`UPDATE join_looks SET status = 'dropped', claim_id = NULL, lease_until = NULL WHERE (status = 'queued' AND created_at < now() - ${STALE}) OR (status = 'running' AND lease_until < now())`);
      if (Date.now() < sweptAt) return;
      sweptAt = Date.now() + 10 * 60_000;
      await rows("DELETE FROM join_looks WHERE status <> 'running' AND created_at < now() - interval '1 day'"); // the limits count one day back
    },
  };
}
