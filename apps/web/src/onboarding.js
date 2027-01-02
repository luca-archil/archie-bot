import { botNamesLock, CHECK_INS, createWhere, dbError, defaultPictureId, GUEST_TOOL_HOSTS, GUEST_TOOLS, REMINDER_STANDS, STANDING, STOP_HANDED, TALK_SHOWN, USE_LIMITS } from '@archie/db';
import { knowsMailSql, standingLook } from '@archie/connectors';
// What a signed-in person can do here: get their machine, sign it in to Claude (or add an API key), check that it
// works, and make a first bot. One step at a time per user.
//
// Hard gate (plan step 4): a real Claude login or key may be used only in a sandbox made from the image that passed the
// gate. Otherwise signIn, check and setKey are refused. The provisioner checks the user's own sandbox again.

import { MachineLimitError, forgetting, undoing } from '@archie/provision';
import { createTriggerStore, skipSchedules, zoneOf } from '@archie/triggers';
import { botFile, broughtBy } from './moving.js';
import { VaultWriteUncertain } from './vault.js';
import { randomBytes } from 'node:crypto';
import { nameProblem, personaProblem, personaValue, renderAgents, PERSONA_FIELDS } from '@archie/core';
import { processAvatar, ImageRefused } from './avatar.js';
import { defaultDrawing, drawnAvatar, drawnSums } from './drawn.js';
import { sharedFolders } from './shared-folders.js';
import { digestSettings } from './digest.js';

const UUID = /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/;

// Pictures a person may send: a handful in ten minutes, so one person can't keep the picture workers busy.
const UPLOAD_WINDOW_MS = 10 * 60_000;
const UPLOADS_PER_WINDOW = 6;
const uploads = new Map();

export const MAX_BOTS = 3; // free plan. The owner of this archie has no limit: bots_unlimited, migration 0080
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/; // as in the bots table
const JOB_MAX = 4000;
const API_KEY_RE = /^sk-ant-api\d{2}-[A-Za-z0-9_-]{20,200}$/;
const CHECK_EVERY_MS = 10_000; // each check is a real request on the user's plan

/**
 * The kinds of bot to start from. Each fills in the form for a new bot, where all of it can be changed: about says what it is, picture is one of ours,
 * searches: may it search the web? Never a tool, and nothing with other people: needs only says what it is no use without.
 */
export const TEMPLATES = Object.freeze({
  helper: { title: 'Helper', about: 'Everyday questions, notes, lists and reminders', picture: { figure: 'mug', background: 'coral' }, searches: true,
    job: 'Help me with everyday things: questions, notes, lists and reminders. Keep track of what I tell you, and when I ask, give me back what matters, short. If something I said has changed since, tell me what changed.' },
  research: { title: 'Researcher', about: 'Looks into things and says where it found them', picture: { figure: 'bulb', background: 'mint' }, searches: true,
    job: 'When I ask a question, look into it properly and answer in a few sentences, with where each fact comes from. Say what you could not confirm. Remember what I have asked before so you can build on it.' },
  mail: { title: 'Mail and calendar', about: 'Knows your day and finds things in your mail', picture: { figure: 'letter', background: 'lilac' }, searches: false, needs: 'It needs your mail or calendar first. Add one on its page, under Its tools.',
    job: 'Help me with my mail and calendar. Tell me what is on my day, find things in my mail, and write a draft when I ask. Don’t send, move or delete anything, or answer an invitation, unless I ask you to. If you can’t reach my mail or calendar, say so.' },
  writing: { title: 'Writing partner', about: 'Helps with messages, posts and documents', picture: { figure: 'page', background: 'pink' }, searches: false,
    job: 'Help me write and edit messages, posts and documents. Learn how I like to write from my corrections and keep to it. Suggest the shorter version when there is one.' },
  planner: { title: 'Day planner', about: 'Keeps your to-dos and says what matters today', picture: { figure: 'clock', background: 'sky' }, searches: false,
    job: 'Help me plan my days and weeks. Keep my to-dos and deadlines, tell me what matters most today, and ask when something I gave you has no date. Keep plans realistic: say so when I have put too much in one day.' },
  ideas: { title: 'Brainstorm partner', about: 'Different directions first, then builds on yours', picture: { figure: 'cloud', background: 'sky' }, searches: true,
    job: 'Help me come up with ideas. Give me a handful of different directions first, not one long answer, and build on the ones I like. Tell me honestly when an idea is weak, and why.' },
  study: { title: 'Study buddy', about: 'Explains step by step and checks that you got it', picture: { figure: 'computer', background: 'mint' }, searches: true,
    job: 'Help me learn. Explain things step by step in plain words, with an example, and check that I got it with a short question. Remember what I found hard and come back to it later.' },
  cooking: { title: 'Cooking helper', about: 'Simple meals from what you have', picture: { figure: 'toast', background: 'coral' }, searches: true,
    job: 'Help me decide what to cook. Suggest simple meals from what I have, with amounts and steps. Remember what I like, what I don’t, and anything I can’t eat, and keep my shopping list.' },
  travel: { title: 'Trip planner', about: 'A plan day by day, with your bookings in one place', picture: { figure: 'rocket', background: 'lilac' }, searches: true,
    job: 'Help me plan trips. Ask for dates, budget and what I enjoy, then suggest a simple plan day by day. Keep the bookings and details I give you in one place, and say what I should still check myself.' },
  habits: { title: 'Habit coach', about: 'Keeps track and cheers you on, without lecturing', picture: { figure: 'cactus', background: 'mint' }, searches: false,
    job: 'Help me stick to my habits. Keep track of what I want to do and how it goes, cheer me on without lecturing, and suggest a smaller step when I keep missing one.' },
});

/** Which tools of the owner's own (hosts: GUEST_TOOL_HOSTS as JSON) are connected to a row of bots and working. */
const CONNECTED = (hosts) => `ARRAY(SELECT DISTINCT t.key FROM bot_connections bc JOIN connections c ON c.id = bc.connection_id AND c.user_id = bc.user_id AND c.status = 'active' AND c.taken_off_at IS NULL AND c.provider LIKE 'mcp:%'
  JOIN jsonb_each_text(${hosts}::jsonb) t ON t.value = c.host WHERE bc.bot_id = bots.id AND bc.user_id = bots.user_id)`;

/** A refusal the page explains. Only its fixed code leaves the server. */
export class Refused extends Error {
  constructor(code) { super(code); this.code = code; }
}

/**
 * @param {object} o
 * @param {object} o.db
 * @param {ReturnType<import('@archie/provision').createProvisioner>|null} o.provisioner  null: not configured yet
 * @param {ReturnType<import('./vault.js').openVault>|null} o.vault                        null: own API keys are off
 * @param {(event: string, fields?: Record<string, string>) => void} [o.log]
 * @param {boolean} [o.passes]  can a rule pass a message on to another bot? See own-rules.js
 * @param {boolean} [o.relay]  connected tools go through the relay, which asks the owner about each request. Without it none can be used for others
 * @param {number} [o.roomMs]  how long to wait before asking again for room for a new machine; longer each time if Archil said no
 */
export function createOnboarding({ db, provisioner, vault, log = () => {}, relay = false, passes = false, roomMs = 15_000 }) {
  const gatePassed = !!provisioner?.approved;
  const busy = new Map(); // user id → what is going on
  const machineFailed = new Set();
  const machineWaits = new Set();
  const checkedAt = new Map();

  async function only(userId, what, fn) {
    if (busy.has(userId)) throw new Refused('busy');
    busy.set(userId, what);
    try {
      return await fn();
    } catch (err) {
      if (err instanceof MachineLimitError) throw Object.assign(new Refused('no_room'), { cause: err });
      if (!(err instanceof Refused)) log(`${what} failed`, { user: userId, ...dbError(err) });
      throw err;
    } finally {
      busy.delete(userId);
    }
  }
  const one = async (sql, params) => (await db.query(sql, params)).rows[0];
  const rows = async (sql, params) => (await db.query(sql, params)).rows;
  /** One of the person's own, ready bots by its name (or id). Anyone else's, or one that isn't there, is the same refusal. */
  async function ownBot(userId, which, idOnly = false) {
    if (typeof which !== 'string' || !which) throw new Refused('no_such_bot');
    const bot = await one(`SELECT id FROM bots WHERE user_id = $1 AND deleted_at IS NULL AND ready_at IS NOT NULL
      AND (id::text = $2 OR NOT $3::boolean AND name = $2)`, [userId, which, idOnly]);
    if (!bot) throw new Refused('no_such_bot');
    return bot;
  }
  /** AGENTS.md on the bot's disk, from what is saved. */
  const writeAgents = (userId, botId, claim) => provisioner.writeAgents(userId, botId, async () => {
    const b = await one('SELECT name, display_name, personality, greeting, job FROM bots WHERE id = $1', [botId]);
    return renderAgents({ name: b.name, displayName: b.display_name, personality: b.personality, greeting: b.greeting, job: b.job });
  }, { claim });
  const userRow = (id) => one('SELECT display_name, sandbox_id, sandbox_image_id, claude_auth, claude_signed_in, claude_checked_at, paused_at FROM users WHERE id = $1', [id]);
  const keyRef = (userId) => `anthropic/${userId}`;
  /** Throws if the account is being deleted. Looked at inside the vault's own lock: the deletion of the key comes after, or nothing is written. */
  async function saveKey(userId, key, claim) {
    const allowed = async () => { await claim?.(); return (await rows('SELECT 1 FROM users WHERE id = $1 AND deleting_at IS NULL', [userId])).length > 0; };
    if (!await vault.set(keyRef(userId), key, { allowed })) throw new Error('the account is being deleted');
  }
  /**
   * The user's own key. status: 'active'; 'revoked' while its removal isn't confirmed, or while a first key is tried;
   * 'error' while another key is tried in its place. Claude isn't used unless it is 'active'.
   */
  const keyRow = (userId) => one("SELECT secret_ref, status FROM connections WHERE user_id = $1 AND provider = 'anthropic'", [userId]);

  async function needMachine(userId) {
    if (!provisioner) throw new Refused('not_configured');
    if (!(await userRow(userId))?.sandbox_id || machineFailed.has(userId)) throw new Refused('no_machine');
  }
  async function needGate(userId) {
    if (!gatePassed) throw new Refused('gate_closed');
    await needMachine(userId);
    if ((await userRow(userId)).sandbox_image_id !== provisioner.imageId) throw new Refused('old_machine');
    await settleKey(userId);
  }
  /**
   * A key that was being removed or tried may still be added at egress. Finish that first; if it fails, nothing is sent.
   * claim: only for a new key, asked before the machine is sent it again and in the transaction that switches it on.
   */
  async function settleKey(userId, claim) {
    const status = (await keyRow(userId))?.status;
    if (status === 'revoked') await dropKey(userId);
    if (status === 'error') {
      await vault?.confirm?.();
      await provisioner.applyClaudeKey(userId, { claim });
      await db.transaction(async (tx) => { await keyStands(userId, tx); await claim?.(tx); });
    }
  }
  const keyStands = (userId, tx = db) => tx.query("UPDATE connections SET status = 'active' WHERE user_id = $1 AND provider = 'anthropic'", [userId]);

  /** Claude answered this account. Being too busy to answer proves nothing about it. */
  const works = (r) => r.ok || r.reason === 'usage_limit';
  const clearClaudeState = `quota_epoch = quota_epoch + 1, limited_until = NULL, limit_noticed_at = NULL, limit_notice_pending = false,
    limit_reset_known = false, background_resume_after = NULL, login_expired_at = NULL, login_noticed_at = NULL,
    login_notice_retry_at = NULL, claude_recheck_after_login = false`;
  const forget = (userId) => db.query('UPDATE users SET claude_auth = NULL, claude_signed_in = false, claude_checked_at = NULL WHERE id = $1', [userId]);

  /** Ask Claude for one word and keep only "works: yes or no" and when. */
  async function look(userId, claim) {
    checkedAt.set(userId, Date.now());
    const auth = await keyRow(userId) ? 'api_key' : 'plan';
    const r = await provisioner.checkClaude(userId, { claim });
    // Out of quota still means the sign-in is good. Too busy, or no usable answer, says nothing about it.
    if (!['busy', 'error'].includes(r.reason)) {
      await db.query(`WITH changed AS (
          UPDATE users SET claude_auth = $2, claude_signed_in = true, claude_checked_at = now(), ${clearClaudeState}
          WHERE id = $1 AND deleting_at IS NULL AND $3
            AND (claude_auth IS DISTINCT FROM $2 OR NOT claude_signed_in OR claude_recheck_after_login)
          RETURNING id
        ) UPDATE users SET claude_auth = $2, claude_signed_in = $3, claude_checked_at = now()
          WHERE id = $1 AND deleting_at IS NULL AND NOT EXISTS (SELECT 1 FROM changed)`, [userId, auth, works(r)]);
    }
    return r;
  }
  async function dropKey(userId) {
    await db.query("UPDATE connections SET status = 'revoked' WHERE user_id = $1 AND provider = 'anthropic'", [userId]);
    await forget(userId);
    await vault?.delete(keyRef(userId));
    await provisioner.applyClaudeKey(userId);
    // Last: until the machine's policy is known to be without the key, the page keeps offering to remove it, and
    // claudeKeyFrom() keeps Claude from being used there.
    await db.query("DELETE FROM connections WHERE user_id = $1 AND provider = 'anthropic'", [userId]);
  }

  const shared = sharedFolders({ db, provisioner, only, needMachine });
  const morning = digestSettings(db);
  const where = createWhere(db);

  return {
    ...shared,
    ...morning,
    shareWhere: where.share,
    whereAgain: where.again,
    forgetWhere: where.forget,
    /** Turns suggestions on or off. zone: the browser's, for somebody who hasn't told archie theirs. Off also ends the one that waits for them. Throws Refused: bad_field. */
    setSuggestions: (userId, { on, zone: name }, { claim } = {}) => {
      const zone = zoneOf(name);
      if (typeof on !== 'boolean' || !zone) throw new Refused('bad_field');
      return db.transaction(async (tx) => {
        if (!(await tx.query('SELECT suggestions_set($1, $2, $3) AS done', [userId, on, zone])).rows[0].done) throw new Refused('bad_field');
        await claim?.(tx);
      });
    },
    async state(userId) {
      const doing = busy.get(userId) ?? null; // before the rows: work that ends while they are read still counts, so the page looks again
      const u = await userRow(userId);
      const { rows: botRows } = await db.query(`SELECT id, name, job, job AS instructions, display_name AS "displayName", icon, personality, greeting, avatar_id IS NOT NULL AS avatar, avatar_id AS "avatarId", CASE WHEN avatar_background IS NOT NULL AND avatar_drawn_id = avatar_id THEN json_strip_nulls(json_build_object('figure', avatar_figure, 'background', avatar_background)) END AS drawing, (SELECT json_build_object('id', a.bot_id, 'version', a.version, 'name', a.app_name, 'status', a.status, 'public', a.is_public, 'note', a.sync_note, 'sync', a.sync_profile, 'permissions', json_build_object('guests', a.guests, 'joins', a.joins), 'levels', json_build_object('guests', a.guests_level, 'joins', a.joins_level)) FROM bot_discord_apps a WHERE a.bot_id = bots.id AND a.status <> 'disabled') AS "discordApp", (SELECT json_build_object('id', s.bot_id, 'version', s.version, 'name', s.app_name, 'status', s.status, 'permissions', json_build_object('channels', s.channels, 'guests', s.guests, 'joins', s.joins), 'levels', json_build_object('guests', s.guests_level, 'joins', s.joins_level)) FROM bot_slack_apps s WHERE s.bot_id = bots.id AND s.status <> 'disabled') AS "slackApp", guest_tools AS "guestTools", read_channels AS "readChannels", no_web AS "noWeb", hands_off AS "handsOff", (SELECT CASE WHEN ${knowsMailSql({ userId: '$1', botId: 'bots.id' })} THEN 'mail' ELSE 'on' END FROM bot_alone s WHERE s.bot_id = bots.id) AS "worksAlone", guest_reminders AS "guestReminders", (SELECT json_build_object('on', c.enabled, 'perDay', c.per_day, 'from', c.quiet_from, 'to', c.quiet_to, 'zone', coalesce((SELECT time_zone FROM users WHERE id = $1), c.time_zone)) FROM bot_check_ins c WHERE c.bot_id = bots.id) AS "checkIns", ${CONNECTED('$2')} AS "guestTools_can", ready_at IS NOT NULL AS ready FROM bots WHERE user_id = $1 AND deleted_at IS NULL ORDER BY created_at, id`, [userId, relay ? JSON.stringify(GUEST_TOOL_HOSTS) : '{}']);
      const rows = botRows.map(({ discordApp, slackApp, guestTools_can: can, avatarId, drawing, checkIns, worksAlone, ...b }) => ({ ...b, ...(worksAlone && { worksAlone }) /* 'on', or 'mail': it may know something from their mail, so it asks each time all the same */, ...(drawing && { drawing }), ...(checkIns && { checkIns }), ...(avatarId && { avatarId }), ...(can.length && { guestToolsConnected: can }), ...(discordApp && { discordApp }), ...(slackApp && { slackApp }) })); // only a bot with its own app has the key
      const { rows: chats } = await db.query(`SELECT surface, workspace_id AS "workspaceId", external_user_id AS "id", name FROM identities WHERE user_id = $1 AND surface <> 'web' ORDER BY created_at, identities.id`, [userId]);
      const here = await where.since(userId);
      return {
        name: u.display_name,
        busy: doing,
        waiting: machineWaits.has(userId), // for room: too many machines are running
        machine: doing === 'machine' ? 'starting' : machineFailed.has(userId) ? 'failed' : !u.sandbox_id ? 'none'
          : gatePassed && u.sandbox_image_id !== provisioner.imageId ? 'old' : 'ready',
        signInOpen: gatePassed,
        webChoice: !!provisioner?.closesWeb, // can a bot be kept from searching the web?
        rulesPass: passes, // can a rule pass a message on to another bot?
        ownKeyOpen: gatePassed && !!vault,
        claude: { auth: await keyRow(userId) ? 'api_key' : u.claude_auth, signedIn: u.claude_signed_in, checkedAt: u.claude_checked_at },
        bots: rows,
        folders: await shared.folders(userId),
        digest: await morning.digest(userId),
        suggests: (await db.query('SELECT enabled FROM suggestions WHERE user_id = $1', [userId])).rows[0]?.enabled ?? false,
        whereSince: here.at, // since when archie knows where they are: never where
        whereStays: here.stays, // the page brings it up to date by itself
        paused: u.paused_at, // since when all of them are
        chats,
        maxBots: (await db.query('SELECT bots_unlimited($1) AS yes', [userId])).rows[0].yes ? null : MAX_BOTS, // null: as many as they like
        templates: Object.entries(TEMPLATES).map(([id, t]) => ({ id, ...t })),
      };
    },

    /** Start making the user's disks and sandbox (about a minute); state() says how it goes. Safe to call again. */
    startMachine(userId, { claim } = {}) {
      if (!provisioner) throw new Refused('not_configured');
      if (busy.has(userId)) throw new Refused('busy');
      return only(userId, 'machine', async () => {
        machineFailed.delete(userId);
        try {
          for (let pause = roomMs; ;) {
            await claim?.(); // it can wait here for hours
            try { await provisioner.provisionUser(userId, { claim }); break; } catch (err) {
              if (!(err instanceof MachineLimitError)) throw err;
              machineWaits.add(userId);
              await new Promise((r) => { setTimeout(r, pause).unref(); });
              if (err.byArchil) pause = Math.min(pause * 2, 10 * 60_000); // asked less and less often
            }
          }
        } catch (err) {
          if (err.code !== 'signed_out') machineFailed.add(userId);
          throw err;
        } finally {
          machineWaits.delete(userId);
        }
      });
    },

    /**
     * Put the person in front of Claude Code's own sign-in. `attach(open)` gets a function that opens it and resolves
     * when its part is over. What passes through is not looked at here.
     */
    signIn: (userId, { claim, ...options }, attach) => only(userId, 'sign-in', async () => {
      await needGate(userId);
      if (await keyRow(userId)) throw new Refused('key_in_use');
      await claim?.();
      const term = await provisioner.openLogin(userId, { ...options, claim });
      attach(term);
      const { exitCode, unresolved } = await term.done;
      if (unresolved) throw new Error('the sign-in could not be confirmed over');
      // The last look was at the sign-in before this one, so it's no reason to wait with the next.
      if (exitCode === 0) {
        await db.query('UPDATE users SET claude_recheck_after_login = true WHERE id = $1 AND deleting_at IS NULL', [userId]);
        checkedAt.delete(userId);
      }
      return { exitCode };
    }),

    check: (userId, { claim } = {}) => only(userId, 'check', async () => {
      await needGate(userId);
      await claim?.();
      if (Date.now() - (checkedAt.get(userId) ?? 0) < CHECK_EVERY_MS) throw new Refused('too_soon');
      return look(userId, claim);
    }),

    /**
     * Use the person's own Anthropic API key instead of a Claude plan, or another one instead of the key they have.
     * It stays in memory and in the machine's egress policy until Claude has answered with it. Only then does it go into
     * the vault, in place of the old one, which otherwise stays in use.
     */
    setKey: (userId, key, { claim } = {}) => only(userId, 'key', async () => {
      await needGate(userId);
      if (!vault) throw new Refused('not_configured');
      // A plan's login token is not ours to hold: plans sign in through Claude Code only.
      if (typeof key !== 'string' || /^sk-ant-o/.test(key.trim())) throw new Refused('not_an_api_key');
      if (!API_KEY_RE.test(key.trim())) throw new Refused('bad_key');
      const ref = keyRef(userId);
      const old = await keyRow(userId) ? await vault.get(ref) : null;
      await claim?.();
      let lost; // what the claim said, as against a write whose answer never came
      const mine = async (tx) => { try { await claim?.(tx); } catch (err) { lost = err; throw err; } };
      let sent = false; // the machine may have the new key
      let saved = false; // the vault has it
      // On record first: until this is settled, Claude isn't used on that machine.
      await db.query(`INSERT INTO connections (user_id, provider, status) VALUES ($1, 'anthropic', 'revoked')
        ON CONFLICT (user_id, provider) DO UPDATE SET status = 'error'`, [userId]);
      try {
        if (!old) await forget(userId);
        checkedAt.set(userId, Date.now());
        const r = await provisioner.tryClaudeKey(userId, key.trim(), async (check) => {
          sent = true;
          if (!works(check)) return false;
          await saveKey(userId, key.trim(), claim);
          saved = true;
          return true;
        }, { claim, onSend: () => { sent = true; } });
        if (works(r)) {
          // Last, once the vault and the machine agree. The claim is asked in the same transaction: whoever is taken off the list or
          // signs out before it is done gets no new key. After the rows, which this holds by then, so that nobody can get in between.
          try {
            await db.transaction(async (tx) => {
              await tx.query(`WITH k AS (UPDATE connections SET secret_ref = $2, status = 'active' WHERE user_id = $1 AND provider = 'anthropic')
                UPDATE users SET claude_auth = 'api_key', claude_signed_in = true, claude_checked_at = now(), ${clearClaudeState} WHERE id = $1`, [userId, ref]);
              await mine(tx);
            });
          } catch (err) {
            if (lost) throw err; // refused: the machine is not sent the new key again, only the one from before
            // It may have been saved with only the answer lost. Then the key is in use everywhere, which is what was asked.
            if ((await keyRow(userId).catch(() => null))?.status === 'active') return r;
            if (old) { await settleKey(userId, mine); return r; }
            // Either of these alone keeps Claude from using the key, so one failing doesn't stop the other.
            await Promise.allSettled([vault.delete(ref), dropKey(userId)]);
            throw err;
          }
          return r;
        }
        // The machine is back to what it had.
        if (old) await keyStands(userId);
        else await db.query("DELETE FROM connections WHERE user_id = $1 AND provider = 'anthropic'", [userId]);
        return ['busy', 'error'].includes(r.reason) ? { ...r, reason: 'key_unchecked' } : r;
      } catch (err) {
        if (!sent) {
          // Nothing but the note above has changed, so the machine is left alone: it may be asleep, and the person no longer allowed to wake it.
          await (old ? keyStands(userId) : db.query("DELETE FROM connections WHERE user_id = $1 AND provider = 'anthropic'", [userId]))
            .catch((e) => log('key not settled', { user: userId, error: e.name }));
          throw err;
        }
        if (old && (saved || err instanceof VaultWriteUncertain)) {
          // Put back the previous key durably before lifting the key-use fence.
          // If the disk still fails, leave the change pending. But a key whose owner may no longer use archie must not be what a later
          // call finds and switches on: then it is taken out, and they give one again.
          try { await saveKey(userId, old); }
          catch (e) {
            log('key not settled', { user: userId, error: e.name });
            if (lost) await db.query("UPDATE connections SET status = 'revoked' WHERE user_id = $1 AND provider = 'anthropic'", [userId]).catch(() => {});
            throw err;
          }
        }
        await settleKey(userId).catch((e) => log('key not settled', { user: userId, error: e.name }));
        throw err;
      }
    }),

    removeKey: (userId) => only(userId, 'key', async () => {
      await needMachine(userId);
      if (!vault) throw new Refused('not_configured');
      await dropKey(userId);
    }),

    /**
     * Change a bot's persona: any of displayName, personality, instructions, greeting. All are checked first and nothing is
     * saved if one is wrong. Saved in the database, then AGENTS.md on the bot's disk is rewritten from what is saved, so
     * saying it again after a failure ends the same. bot: its name (or id). Someone else's bot is a bot that isn't there.
     * was: what each of these fields said (as in the row) when the change was asked for. If one says something else by now, other than what is being saved, nothing is.
     * undo: puts back what was there, so an empty display name takes it away, and botName is its id: a bot can be named like another one's id.
     * Throws Refused: no_such_bot, bad_field, bad_value, bad_name, too_long, changed_since.
     */
    editBot: (userId, botName, changes, { claim, was, undo = false } = {}) => only(userId, 'edit', async () => {
      await claim?.();
      const entries = Object.entries(changes && typeof changes === 'object' && !Array.isArray(changes) ? changes : {});
      if (!entries.length) throw new Refused('bad_field');
      const bot = await ownBot(userId, botName, undo);
      await db.transaction(async (tx) => {
        if (entries.some(([field]) => field === 'displayName')) await tx.query(`SELECT ${botNamesLock('$1')}`, [userId]); // the owner's Allow on a card may be changing one too
        const others = (await tx.query('SELECT name, display_name FROM bots WHERE user_id = $1 AND id <> $2 AND deleted_at IS NULL', [userId, bot.id])).rows.flatMap((b) => [b.name, b.display_name].filter(Boolean));
        for (const [field, value] of entries) {
          const problem = undo && field === 'displayName' && value === '' ? null : personaProblem(field, value, others);
          if (problem) throw new Refused(problem);
        }
        if (was) {
          const { rows: [now] } = await tx.query('SELECT display_name, personality, greeting, job FROM bots WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL FOR UPDATE', [bot.id, userId]);
          if (!now) throw new Refused('no_such_bot');
          if (entries.some(([field, value]) => ![was[field] ?? null, personaValue(value)].includes(now[PERSONA_FIELDS[field]]))) throw new Refused('changed_since');
        }
        const sets = entries.map(([field], i) => `${PERSONA_FIELDS[field]} = $${i + 3}`).join(', ');
        await tx.query(`UPDATE bots SET ${sets} WHERE id = $1 AND user_id = $2`, [bot.id, userId, ...entries.map(([, value]) => personaValue(value))]);
      });
      await writeAgents(userId, bot.id, claim);
    }),

    /** Write a bot's AGENTS.md again from what is saved now. By its id, not its name. Throws Refused: no_such_bot. */
    syncBot: (userId, botId, { claim } = {}) => only(userId, 'edit', async () => {
      await claim?.();
      if (!await one('SELECT 1 FROM bots WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL AND ready_at IS NOT NULL', [botId, userId])) throw new Refused('no_such_bot');
      await writeAgents(userId, botId, claim);
    }),

    /** What others may use through a bot, while they may talk to it: one of GUEST_TOOLS, on or off. By the bot's id, not its name: a page from before a bot was replaced
     * says nothing about the new one. claim: asked in the same transaction, so nothing is switched for somebody who has just signed out. Throws Refused: no_such_bot, no_such_permission,
     * tool_not_connected (a tool of the owner's own, which has to be connected to this bot, with the relay on; turning it off always works). */
    async guestTool(userId, botId, tool, on, { claim } = {}) {
      if (!GUEST_TOOLS.includes(tool)) throw new Refused('no_such_permission');
      if (typeof botId !== 'string') throw new Refused('no_such_bot');
      await db.transaction(async (tx) => {
        if (on && Object.hasOwn(GUEST_TOOL_HOSTS, tool)) {
          const { rows: [b] } = await tx.query(`SELECT ${CONNECTED('$3')} AS can FROM bots WHERE id::text = $1 AND user_id = $2 AND deleted_at IS NULL`, [botId, userId, relay ? JSON.stringify(GUEST_TOOL_HOSTS) : '{}']);
          if (!b) throw new Refused('no_such_bot');
          if (!b.can.includes(tool)) throw new Refused('tool_not_connected');
        }
        const { rowCount } = await tx.query("UPDATE bots SET guest_tools_rev = guest_tools_rev + ($3 = ANY (guest_tools) AND NOT $4)::int, guest_tools = array_remove(guest_tools, $3::text) || CASE WHEN $4 THEN ARRAY[$3::text] ELSE '{}' END WHERE id::text = $1 AND user_id = $2 AND deleted_at IS NULL AND ready_at IS NOT NULL", [botId, userId, tool, on]);
        if (!rowCount) throw new Refused('no_such_bot');
        await claim?.(tx);
      });
    },

    /** May a bot, asked by its owner, list and read the channels both can read (apps/worker/src/channels.js)? By its id, like guestTool. Throws Refused: no_such_bot. */
    async readChannels(userId, botId, on, { claim } = {}) {
      if (typeof botId !== 'string') throw new Refused('no_such_bot');
      await db.transaction(async (tx) => {
        const { rowCount } = await tx.query('UPDATE bots SET read_channels = $3 WHERE id::text = $1 AND user_id = $2 AND deleted_at IS NULL AND ready_at IS NOT NULL', [botId, userId, on === true]);
        if (!rowCount) throw new Refused('no_such_bot');
        await claim?.(tx);
      });
    },

    /** May a bot search the web? Yes until its owner turns it off, which counts for others too: an answer to one of them that may be searching ends. By its id, like guestTool. Throws Refused: no_such_bot, web_stays. */
    async searchesWeb(userId, botId, on, { claim } = {}) {
      if (typeof botId !== 'string') throw new Refused('no_such_bot');
      if (on !== true && !provisioner?.closesWeb) throw new Refused('web_stays');
      await db.transaction(async (tx) => {
        const { rowCount } = await tx.query(`UPDATE bots SET no_web = NOT $3::boolean, guest_tools_rev = guest_tools_rev + (NOT $3 AND NOT no_web AND 'web_search' = ANY (guest_tools))::int
          WHERE id::text = $1 AND user_id = $2 AND deleted_at IS NULL AND ready_at IS NOT NULL`, [botId, userId, on === true]);
        if (!rowCount) throw new Refused('no_such_bot');
        await claim?.(tx);
      });
    },

    /** Does a bot work without asking, with a minute to stop what it sends (packages/db/src/works-alone.js)? Turned off, what waits to go by itself is stopped. By its id, like guestTool. Throws Refused: no_such_bot. */
    async worksAlone(userId, botId, on, { claim } = {}) {
      if (typeof botId !== 'string') throw new Refused('no_such_bot');
      await db.transaction(async (tx) => {
        const { rows: [bot] } = await tx.query('SELECT bot_alone_set($1, b.id, $3) AS set FROM bots b WHERE b.id::text = $2 AND b.user_id = $1 AND b.deleted_at IS NULL AND b.ready_at IS NOT NULL', [userId, botId, on === true]);
        if (typeof bot?.set !== 'boolean') throw new Refused('no_such_bot');
        await claim?.(tx);
      });
    },

    /**
     * May a bot hand work to its owner's other bots (apps/worker/src/hand-offs.js)? Turned off, what it handed over and nobody began yet doesn't happen either.
     * By its id, like guestTool. Throws Refused: no_such_bot.
     */
    async handsOff(userId, botId, on, { claim } = {}) {
      if (typeof botId !== 'string') throw new Refused('no_such_bot');
      await db.transaction(async (tx) => {
        const { rows: [bot] } = await tx.query('UPDATE bots SET hands_off = $3 WHERE id::text = $1 AND user_id = $2 AND deleted_at IS NULL AND ready_at IS NOT NULL RETURNING id', [botId, userId, on === true]);
        if (!bot) throw new Refused('no_such_bot');
        if (on !== true) await tx.query(STOP_HANDED, [bot.id, userId]);
        await claim?.(tx);
      });
    },

    /**
     * May a bot write to its owner by itself when it has something for them (apps/worker/src/check-ins.js), how many full answers a day may that take, and from
     * which hour to which not at all? zone: the browser's, for an owner who hasn't told archie theirs. A look that is going on ends. By its id, like guestTool.
     * Throws Refused: no_such_bot, bad_field.
     */
    async checkIns(userId, botId, { on, perDay, from, to, zone: name } = {}, { claim } = {}) {
      if (typeof botId !== 'string') throw new Refused('no_such_bot');
      const within = (n, least, most) => Number.isInteger(n) && n >= least && n <= most;
      const zone = zoneOf(name);
      if (typeof on !== 'boolean' || !within(perDay, 1, CHECK_INS.perDay) || !within(from, 0, 23) || !within(to, 0, 23) || from === to || !zone) throw new Refused('bad_field');
      await db.transaction(async (tx) => {
        const { rowCount } = await tx.query(`INSERT INTO bot_check_ins AS c (user_id, bot_id, enabled, per_day, quiet_from, quiet_to, time_zone)
            SELECT user_id, id, $3, $4, $5, $6, $7 FROM bots WHERE id::text = $1 AND user_id = $2 AND deleted_at IS NULL AND ready_at IS NOT NULL
          ON CONFLICT (bot_id) DO UPDATE SET enabled = excluded.enabled, per_day = excluded.per_day, quiet_from = excluded.quiet_from, quiet_to = excluded.quiet_to,
            time_zone = excluded.time_zone, next_at = CASE WHEN c.enabled THEN c.next_at ELSE now() END, status = 'waiting', claim_id = NULL, lease_until = NULL`,
        [botId, userId, on, perDay, from, to, zone]);
        if (!rowCount) throw new Refused('no_such_bot');
        await claim?.(tx);
      });
    },

    /** Pause all of somebody's bots, or turn them back on: while they are paused nothing starts (packages/db/migrations/0071). What one is doing already it finishes. Throws Refused: bad_field. */
    async pauseBots(userId, on, { claim } = {}) {
      if (typeof on !== 'boolean') throw new Refused('bad_field');
      await db.transaction(async (tx) => {
        // The lock on the account is what a message being taken in and a run being started wait for, or it waits for them.
        const { rows: [was] } = await tx.query('SELECT paused_at FROM users WHERE id = $1 AND deleting_at IS NULL FOR NO KEY UPDATE', [userId]);
        if (was && !on && was.paused_at) await skipSchedules(tx, userId);
        if (was && on !== !!was.paused_at) await tx.query('UPDATE users SET paused_at = CASE WHEN $2 THEN now() END WHERE id = $1', [userId, on]);
        await claim?.(tx);
      });
    },

    /**
     * Deletes a bot, as /archie delete does: gone from here at once, so its place and its name are free, and the worker takes its files and memory
     * away and says so in the person's chat. One that isn't finished can go too. Throws Refused: no_such_bot, busy (a bot is being made or changed).
     */
    async deleteBot(userId, botId, { claim, allowed } = {}) {
      if (typeof botId !== 'string') throw new Refused('no_such_bot');
      if (busy.has(userId)) throw new Refused('busy');
      await db.transaction(async (tx) => {
        const { rows: [bot] } = await tx.query(`UPDATE bots SET deleted_at = now() WHERE id::text = $1 AND user_id = $2 AND deleted_at IS NULL
          AND EXISTS (SELECT 1 FROM users WHERE id = $2 AND deleting_at IS NULL) RETURNING id, name`, [botId, userId]);
        if (!bot) throw new Refused('no_such_bot');
        // decided: it is done here already, so the worker finishes it whatever becomes of the account it tells. That is one that may use archie.
        const { rows } = await tx.query(`SELECT surface, workspace_id AS "workspaceId", external_user_id AS "externalUserId" FROM identities WHERE user_id = $1 AND surface <> 'web' ORDER BY created_at, id`, [userId]);
        let tell = null;
        for (const to of rows) if (!tell && (!allowed || await allowed(to, tx))) tell = to;
        if (!tell) throw new Refused('not_invited');
        await tx.query("INSERT INTO chores (user_id, kind, args, tell) VALUES ($1, 'delete_bot', $2::jsonb, $3::jsonb)", [userId, JSON.stringify({ botId: bot.id, name: bot.name, decided: true }), JSON.stringify(tell)]);
        await claim?.(tx);
      });
    },

    /** May others have a bot remind them of something, while they may talk to it? By its id, like guestTool. Off drops what is waiting (packages/db/src/guest-reminders.js), so only a plain false does that. Throws Refused: no_such_bot, bad_field. */
    async guestReminders(userId, botId, on, { claim } = {}) {
      if (typeof botId !== 'string') throw new Refused('no_such_bot');
      if (typeof on !== 'boolean') throw new Refused('bad_field');
      await db.transaction(async (tx) => {
        const { rowCount } = await tx.query('UPDATE bots SET guest_reminders = $3 WHERE id::text = $1 AND user_id = $2 AND deleted_at IS NULL AND ready_at IS NOT NULL', [botId, userId, on]);
        if (!rowCount) throw new Refused('no_such_bot');
        await claim?.(tx);
      });
    },

    /** What others asked a bot to remind them of and is still waiting, the next one first. cancel: the id of one to take away before that; one that is gone already, or being sent,
     * is no error. Throws Refused: no_such_bot, bad_field. */
    async waitingReminders(userId, botId, cancel, { claim } = {}) {
      if (typeof botId !== 'string') throw new Refused('no_such_bot');
      if (cancel !== undefined && !(typeof cancel === 'string' && UUID.test(cancel))) throw new Refused('bad_field');
      return db.transaction(async (tx) => {
        const { rows: [bot] } = await tx.query('SELECT id FROM bots WHERE id::text = $1 AND user_id = $2 AND deleted_at IS NULL', [botId, userId]);
        if (!bot) throw new Refused('no_such_bot');
        if (cancel) await tx.query('DELETE FROM guest_reminders WHERE id = $1 AND bot_id = $2 AND NOT sent', [cancel, bot.id]);
        const { rows: reminders } = await tx.query(`SELECT id, guest, words, due_at AS due, reply_to->>'surface' AS surface, reply_to->>'workspaceId' AS "workspaceId", reply_to->>'channelId' AS "channelId"
          FROM guest_reminders r WHERE bot_id = $1 AND NOT sent AND ${REMINDER_STANDS} ORDER BY due_at, id`, [bot.id]);
        await claim?.(tx);
        return { reminders };
      });
    },

    /** What a bot may do without asking, the newest first. stop: the id of one to end; one that is gone already is no error. Throws Refused: no_such_bot, bad_field. */
    async withoutAsking(userId, botId, stop, { claim } = {}) {
      if (typeof botId !== 'string') throw new Refused('no_such_bot');
      if (stop !== undefined && !(typeof stop === 'string' && UUID.test(stop))) throw new Refused('bad_field');
      return db.transaction(async (tx) => {
        const { rows: [bot] } = await tx.query('SELECT id FROM bots WHERE id::text = $1 AND user_id = $2 AND deleted_at IS NULL', [botId, userId]);
        if (!bot) throw new Refused('no_such_bot');
        // With it go the ones that are over: their days have passed, or the tool was signed in to again, moved or taken from the bot.
        await tx.query(`DELETE FROM standing_approvals s WHERE s.bot_id = $1 AND (s.id = $2 OR s.expires_at <= now() OR NOT EXISTS (SELECT 1 FROM bot_connections bc JOIN connections c ON c.id = bc.connection_id
          WHERE bc.bot_id = s.bot_id AND bc.connection_id = s.connection_id AND bc.access_gen = s.access_gen AND c.conn_gen = s.conn_gen AND c.url = s.url))`, [bot.id, stop ?? null]);
        const { rows } = await tx.query(`SELECT s.id, s.covers, s.free, s.tool, s.args, c.name, s.expires_at AS ends, s.used_total AS used, s.last_used_at AS last,
            CASE WHEN s.used_on = (clock_timestamp() AT TIME ZONE 'UTC')::date THEN s.used_today ELSE 0 END AS today
          FROM standing_approvals s JOIN connections c ON c.id = s.connection_id WHERE s.bot_id = $1 ORDER BY s.created_at DESC, s.id`, [bot.id]);
        await claim?.(tx);
        return { most: STANDING.day, rules: rows.map(({ id, ends, used, last, today, ...rule }) => ({ id, ends, used, last, today, ...standingLook(rule) })) };
      });
    },

    /** Why a bot has been quiet: times and fixed words (packages/db/src/quiet.js), never what anybody wrote. Throws Refused: no_such_bot. */
    async whyQuiet(userId, botName) {
      const bot = await ownBot(userId, botName);
      const why = (await one('SELECT bot_quiet($1, $2) AS why', [userId, bot.id])).why;
      if (!why) throw new Refused('no_such_bot'); // deleted just now
      return why;
    },

    /**
     * How much a bot was used lately: how many of its owner's messages it answered, how often it worked by itself (a schedule, task or watch), and how many
     * messages of each other person it answered (packages/db/src/guest-days.js). Numbers only. An answer that
     * couldn't be delivered (a run with an error) isn't one. Days are those the answer was finished on, in UTC, and today counts as one. Throws Refused: no_such_bot.
     * @returns {Promise<{ you: Count, itself: Count, others: Count & { people: number }, people: (Count & { surface: string, guest: string })[] }>} Count: { week: number, month: number }
     */
    async botUse(userId, botId, { claim } = {}) {
      const bot = typeof botId === 'string' && await one('SELECT id FROM bots WHERE id::text = $1 AND user_id = $2 AND deleted_at IS NULL', [botId, userId]);
      if (!bot) throw new Refused('no_such_bot');
      const { today } = await one("SELECT (now() AT TIME ZONE 'UTC')::date::text AS today"); // once, so that both counts go back equally far
      const from = (days) => `$2::date - ${days - 1}`;
      const runs = await one(`SELECT count(*) FILTER (WHERE mine AND week)::int AS "youWeek", count(*) FILTER (WHERE mine)::int AS "youMonth", count(*) FILTER (WHERE NOT mine AND week)::int AS "itselfWeek", count(*) FILTER (WHERE NOT mine)::int AS "itselfMonth"
        FROM (SELECT trigger_kind = 'message' AS mine, finished_at >= (${from(USE_LIMITS.week)})::timestamp AT TIME ZONE 'UTC' AS week FROM runs
          WHERE bot_id = $1 AND status = 'succeeded' AND error IS NULL AND finished_at >= (${from(USE_LIMITS.days)})::timestamp AT TIME ZONE 'UTC') r`, [bot.id, today]);
      const everybody = await rows(`SELECT surface, guest, coalesce(sum(answers) FILTER (WHERE day >= ${from(USE_LIMITS.week)}), 0)::int AS week, sum(answers)::int AS month
        FROM guest_days WHERE bot_id = $1 AND day >= ${from(USE_LIMITS.days)} GROUP BY surface, guest ORDER BY month DESC, week DESC, surface, guest`, [bot.id, today]);
      await claim?.();
      const sum = (key) => everybody.reduce((all, p) => all + p[key], 0);
      return { you: { week: runs.youWeek, month: runs.youMonth }, itself: { week: runs.itselfWeek, month: runs.itselfMonth },
        others: { week: sum('week'), month: sum('month'), people: everybody.length }, people: everybody.slice(0, USE_LIMITS.people) };
    },

    /**
     * What a bot remembers, after forgetting some of it if asked: { file }, { line } or { all: true }. Its texts go to its
     * owner only, and never into a log. Throws Refused: no_such_bot, bad_field.
     */
    botMemory: (userId, botId, asked = null, { claim } = {}) => only(userId, 'memory', async () => {
      const forget = asked && forgetting(asked);
      if (asked && !forget) throw new Refused('bad_field');
      await claim?.();
      // By its id alone, never its name: a card left over from another account, or from a bot since replaced, is then about no bot.
      const bot = typeof botId === 'string' && await one('SELECT id FROM bots WHERE user_id = $1 AND id::text = $2 AND deleted_at IS NULL AND ready_at IS NOT NULL', [userId, botId]);
      if (!bot) throw new Refused('no_such_bot');
      await needMachine(userId);
      const now = await provisioner.botMemory(userId, bot.id, forget, { claim });
      if (asked?.all === true) await rows('SELECT bot_talk_remove($1, $2, NULL, NULL)', [userId, bot.id]); // and what was said lately (packages/db/src/talk.js)
      if (asked?.all === true) await rows('DELETE FROM page_messages WHERE user_id = $1 AND bot_id = $2', [userId, bot.id]); // and their chat on this page
      await claim?.(); // that can take a minute: nothing is shown to a session that ended meanwhile. What it had begun to forget stays forgotten.
      return now;
    }),

    /**
     * The earlier points a bot's memory and work files can go back to, newest first; what going back to one changes ({ look: id }); or
     * going back ({ undo: id, seen }), which answers with the points there are then, or like a look when that is no longer what it would change. Never what is in a file, only its name, to its owner.
     * Throws Refused: no_such_bot, bad_field, bot_working (any of theirs: they share a machine), point_gone.
     * @returns {Promise<{ points: { id: string, at: Date, kind: string|null, memory: boolean, files: boolean }[] } | { changes: object }>}
     */
    botUndo: (userId, botId, asked = {}, { claim } = {}) => only(userId, 'undo', async () => {
      const ask = undoing(asked);
      if (!ask) throw new Refused('bad_field');
      await claim?.();
      const bot = typeof botId === 'string' && await one('SELECT id FROM bots WHERE user_id = $1 AND id::text = $2 AND deleted_at IS NULL AND ready_at IS NOT NULL', [userId, botId]);
      if (!bot) throw new Refused('no_such_bot');
      await needMachine(userId);
      if (ask.undo && await one("SELECT 1 FROM runs WHERE user_id = $1 AND status = 'running' LIMIT 1", [userId])) throw new Refused('bot_working'); // it would wait for that, which can take long
      const now = await provisioner.botUndo(userId, bot.id, ask, { claim });
      if (now.gone) throw new Refused('point_gone');
      const kinds = now.points?.length ? new Map((await rows('SELECT id::text AS id, trigger_kind AS kind FROM runs WHERE user_id = $1 AND bot_id = $2 AND id::text = ANY($3)', [userId, bot.id, now.points.map((p) => p.run).filter(Boolean)])).map((r) => [r.id, r.kind])) : null;
      await claim?.();
      return kinds ? { points: now.points.map(({ run, ...p }) => ({ ...p, kind: run === null ? 'undo' : kinds.get(run) ?? null })) } : now;
    }),

    /**
     * What a bot remembers of its latest conversations, after removing some of it if asked: { place, id } for one exchange, { place, all: true }
     * for all of a place. No machine is needed. Of what others said there is only a count and since when. Throws Refused: no_such_bot, bad_field.
     * @returns {Promise<{ places: { place: string, surface: string|null, channel: string|null, own: { id: string, said: string|null, answer: string, at: Date }[], others: { count: number, from: Date, to: Date }|null }[], more: boolean }>}
     */
    botTalk: (userId, botId, asked = null, { claim } = {}) => only(userId, 'talk', async () => {
      const { place, id, all } = asked ?? {};
      const which = id === undefined ? all === true : all === undefined && typeof id === 'string' && /^\d{1,18}$/.test(id);
      if (asked && !(which && typeof place === 'string' && place.length <= 300 && !place.includes('\0'))) throw new Refused('bad_field');
      await claim?.();
      const bot = typeof botId === 'string' && await one('SELECT id FROM bots WHERE user_id = $1 AND id::text = $2 AND deleted_at IS NULL', [userId, botId]);
      if (!bot) throw new Refused('no_such_bot');
      if (asked) await rows('SELECT bot_talk_remove($1, $2, $3, $4)', [userId, bot.id, place, id ?? null]);
      const found = await rows('SELECT * FROM bot_talk_list($1, $2)', [userId, bot.id]); // newest first
      const places = new Map();
      for (const { place: at, id: own, said, answer, at: when } of found.slice(0, TALK_SHOWN)) {
        if (!places.has(at)) {
          const channel = at === 'private' ? null : at.split(':');
          places.set(at, { place: at, surface: channel?.[0] ?? null, channel: channel?.at(-1) ?? null, own: [], others: null });
        }
        const p = places.get(at);
        if (own) p.own.push({ id: own, said, answer, at: when });
        else p.others = { count: (p.others?.count ?? 0) + 1, from: when, to: p.others?.to ?? when };
      }
      await claim?.();
      return { places: [...places.values()], more: found.length > TALK_SHOWN };
    }),

    /**
     * A bot as a file (moving.js), and what is not in it. Wakes its machine for its notes, like looking at them. By its id, as in botMemory.
     * Throws Refused: no_such_bot.
     */
    exportBot: (userId, botId, { claim } = {}) => only(userId, 'memory', async () => {
      await claim?.();
      const bot = typeof botId === 'string' && await one(`SELECT id, name, display_name AS "displayName", personality, greeting, job,
        CASE WHEN avatar_background IS NOT NULL AND avatar_drawn_id = avatar_id THEN json_strip_nulls(json_build_object('figure', avatar_figure, 'background', avatar_background)) END AS drawing
        FROM bots WHERE user_id = $1 AND id::text = $2 AND deleted_at IS NULL AND ready_at IS NOT NULL`, [userId, botId]);
      if (!bot) throw new Refused('no_such_bot');
      await needMachine(userId);
      const memory = await provisioner.botMemory(userId, bot.id, null, { claim, whole: true });
      const plans = await createTriggerStore(db).list(userId, undefined, bot.id);
      await claim?.(); // as in botMemory: nothing for a session that ended meanwhile
      return botFile(bot, memory, plans);
    }),

    /** Bots from before they came with a drawing get one. Only where there is no picture: one that somebody chose stays. */
    async drawMissing() {
      const { rows } = await db.query(`SELECT id, place FROM (SELECT b.id, b.avatar_id, (row_number() OVER (PARTITION BY b.user_id ORDER BY b.created_at, b.id) - 1)::int AS place
        FROM bots b JOIN users u ON u.id = b.user_id WHERE b.deleted_at IS NULL AND u.deleting_at IS NULL) AS live WHERE avatar_id IS NULL`);
      for (const { id, place } of rows) {
        const { figure, background } = defaultDrawing(place);
        await db.query('UPDATE bots SET avatar_png = $2, avatar_id = $3, avatar_figure = $4, avatar_background = $5, avatar_drawn_id = $3 WHERE id = $1 AND avatar_id IS NULL AND deleted_at IS NULL',
          [id, drawnAvatar(figure, background), defaultPictureId(), figure, background]);
      }
    },

    /** Write down which drawing a bot has, for those that got theirs before that was kept, or from an earlier version since. A picture that isn't exactly one of ours stays as it is. */
    async nameDrawings() {
      await db.query(`UPDATE bots SET avatar_figure = d.figure, avatar_background = d.background, avatar_drawn_id = bots.avatar_id
        FROM unnest($1::text[], $2::text[], $3::text[]) AS d(sum, figure, background)
        WHERE bots.avatar_id IS NOT NULL AND bots.avatar_drawn_id IS DISTINCT FROM bots.avatar_id AND bots.deleted_at IS NULL AND encode(sha256(bots.avatar_png), 'hex') = d.sum`,
      ['sum', 'figure', 'background'].map((key) => drawnSums.map((d) => d[key])));
    },

    /**
     * Give a bot a picture: one of archie's own drawings, by the names of the drawing and its background ({ figure, background }), or
     * uploaded bytes (a PNG or JPEG), which are checked and re-made as a 512x512 PNG. It is kept under a new
     * random id, so the old address stops working. Throws Refused: no_such_bot, bad_image, image_too_big.
     */
    setAvatar: (userId, botName, picture, { claim } = {}) => only(userId, 'avatar', async () => {
      await claim?.();
      const bot = await ownBot(userId, botName);
      const now = Date.now();
      const recent = (uploads.get(userId) ?? []).filter((t) => now - t < UPLOAD_WINDOW_MS);
      if (recent.length >= UPLOADS_PER_WINDOW) throw new Refused('too_many_uploads');
      uploads.set(userId, [...recent, now]);
      let png;
      const drawing = Buffer.isBuffer(picture) ? null : picture;
      if (!Buffer.isBuffer(picture)) {
        png = drawnAvatar(picture.figure, picture.background);
        if (!png) throw new Refused('bad_image');
      } else try { png = await processAvatar(picture); } catch (error) {
        if (error instanceof ImageRefused) throw new Refused(error.code);
        throw error;
      }
      await claim?.();
      // With a picture of their own it keeps the colour it had.
      await db.query('UPDATE bots SET avatar_png = $3, avatar_id = $4, avatar_figure = $5, avatar_background = coalesce($6, CASE WHEN avatar_drawn_id = avatar_id THEN avatar_background END), avatar_drawn_id = $4 WHERE id = $1 AND user_id = $2',
        [bot.id, userId, png, randomBytes(16).toString('hex'), drawing?.figure ?? null, drawing?.background ?? null]);
    }),

    /** Make a bot from a template or a described job. Calling it again with the name finishes one that broke off; without a personality that one keeps its own.
     *  searches: may it search the web? Left out, a new one may and one that broke off keeps what was chosen. Only a true lets it,
     *  and one that broke off with a no keeps that, unless yesFor is its id: the person picked yes on the form for that very bot. keptOff: it asked to, and may not. */
    /** home: where it posts when it runs unasked; without it, a private message to the account the person has had longest. */
    createBot: (userId, { name, template, job, personality, searches, yesFor, from = null }, { claim, home = null } = {}) => only(userId, 'bot', async () => {
      await claim?.();
      await needMachine(userId);
      if (typeof name !== 'string' || !NAME_RE.test(name)) throw new Refused('bad_name');
      const text = (typeof job === 'string' && job.trim()) || (Object.hasOwn(TEMPLATES, String(template)) ? TEMPLATES[template].job : '');
      if (!text || text.length > JOB_MAX) throw new Refused('bad_job');
      const problem = personality === undefined ? null : personaProblem('personality', personality);
      if (problem) throw new Refused(problem);
      if (searches !== undefined && searches !== true && !provisioner?.closesWeb) throw new Refused('web_stays');
      const { time_zone: zone } = await one('SELECT time_zone FROM users WHERE id = $1', [userId]);
      const brings = from && broughtBy(from, zone, Date.now());
      if (typeof brings === 'string') throw new Refused(brings);
      const known = async (on) => {
        const [bot] = (await on.query('SELECT id, ready_at, personality, no_web FROM bots WHERE user_id = $1 AND name = $2 AND deleted_at IS NULL', [userId, name])).rows;
        if (bot?.ready_at) throw new Refused('name_taken');
        return bot;
      };
      await known(db); // said at once; what is asked under the lock below is what counts
      let bot;
      let keptOff = false;
      let shown = null; // the name it shows in its file, unless another bot here has it, or one like it
      const draft = (own) => db.transaction(async (tx) => {
        await own(tx);
        bot = await known(tx);
        const again = !!bot;
        keptOff = searches === true && !!bot?.no_web && yesFor !== bot.id;
        const voice = personality === undefined ? bot?.personality ?? null : personaValue(personality);
        if (bot) await tx.query('UPDATE bots SET job = $2, personality = $3 WHERE id = $1', [bot.id, text, voice]);
        else {
          const { n: place } = (await tx.query('SELECT count(*)::int AS n FROM bots WHERE user_id = $1 AND deleted_at IS NULL', [userId])).rows[0];
          const { figure, background } = defaultDrawing(place);
          [bot] = (await tx.query(`INSERT INTO bots (user_id, name, job, personality, avatar_png, avatar_id, avatar_figure, avatar_background, avatar_drawn_id, home_channel) SELECT $1, $2, $3, $8, $6, $7, $9, $10, $7, coalesce($5::jsonb, (
              SELECT jsonb_build_object('surface', surface, 'workspaceId', workspace_id, 'externalUserId', external_user_id)
              FROM identities WHERE user_id = $1 AND surface <> 'web' ORDER BY created_at, id LIMIT 1))
            WHERE (SELECT count(*) FROM bots WHERE user_id = $1 AND deleted_at IS NULL) < $4 OR bots_unlimited($1) RETURNING id`, [userId, name, text, MAX_BOTS, home && JSON.stringify(home), drawnAvatar(figure, background), defaultPictureId(), voice, figure, background])).rows;
          if (!bot) throw new Refused('too_many_bots');
        }
        if (searches !== undefined) await tx.query('UPDATE bots SET no_web = $2 WHERE id = $1', [bot.id, searches !== true || keptOff]);
        const greeting = brings ? personaValue(brings.greeting) : null;
        await tx.query(`SELECT ${botNamesLock('$1')}`, [userId]);
        const others = (await tx.query('SELECT name, display_name FROM bots WHERE user_id = $1 AND id <> $2 AND deleted_at IS NULL', [userId, bot.id])).rows.flatMap((b) => [b.name, b.display_name].filter(Boolean));
        if (brings?.displayName && !nameProblem(brings.displayName, others)) shown = brings.displayName;
        await tx.query('UPDATE bots SET display_name = $2, greeting = $3 WHERE id = $1', [bot.id, shown, greeting]);
        return {
          botId: bot.id, agents: renderAgents({ name, displayName: shown, personality: voice, greeting, job: text }),
          // One made again after it failed may have the notes of a file on its disk by now: it gets those of this request, or none.
          write: brings?.write.write.length || again ? brings?.write ?? { write: [] } : null,
        };
      });
      const publish = (own) => db.transaction(async (tx) => {
        await own(tx);
        await claim?.(tx);
        const store = createTriggerStore(tx);
        for (const { kind, ...plan } of brings?.plans ?? []) { // paused: the bot in the file may still be at work itself
          const { id } = await store.create(userId, bot.id, kind, plan);
          await store.pause(userId, kind, id);
        }
        await tx.query('UPDATE bots SET ready_at = now() WHERE id = $1', [bot.id]);
      });
      await provisioner.makeBot(userId, { draft, publish, claim });
      return { shown, ...(keptOff && { keptOff }) };
    }),
  };
}

/** What the provisioner asks for a user's own key: createProvisioner({ claudeKey: claudeKeyFrom({ db, vault }) }). */
export const claudeKeyFrom = ({ db, vault }) => async (userId, { forPolicy = false } = {}) => {
  const { rows } = await db.query("SELECT secret_ref, status FROM connections WHERE user_id = $1 AND provider = 'anthropic'", [userId]);
  if (!rows[0]) return null;
  if (rows[0].status !== 'active') {
    if (!forPolicy) throw Object.assign(new Error("the user's own API key is still being changed or removed in their sandbox"), { code: 'key_pending' });
    if (rows[0].status === 'revoked') return null;
  }
  const key = await vault?.get(rows[0].secret_ref);
  // Never fall back to the user's plan when they chose a key.
  if (!key) throw new Error("the user's own API key can't be read from the vault");
  return key;
};
