import { dbError, tokensOf, weightOf } from '@archie/db';
import { createApprovals } from '@archie/connectors';
// Worker: takes runs off the queue (the runs table), runs the bot in its user's sandbox and puts the reply in the
// thread it came from, or, if nobody asked for it, in the bot's home channel. Also makes and deletes bots asked for in chat (the chores table). Any number of workers can run.
//
// What a worker takes is claimed for one attempt. If the claim runs out, the worker stops what it was doing, or is dead.
// Another one then makes sure the bot has really stopped, and only after that closes the run as interrupted and tells the
// person: it may have done half its work, so it isn't simply run again. Until then the bot's next message waits.
// Making or deleting a bot is safe to repeat, so that is.
import { randomUUID } from 'node:crypto';
import { botIdentity, customEmoji, emojiOf, FILE_LIMITS, previewText, previewWithoutRequests, reactionNote, renderAgents, SIGN_IN_SURFACES, takeReactions } from '@archie/core';
import { noteMail, readsMailSql } from '@archie/connectors';
import { ImageNotApprovedError, MachineLimitError, UnresolvedRunError } from '@archie/provision';
import { fitsReminder, isPlain, plainKept, plainMessage, reminderButtons, reminderSource, reminderText, passedOn, passText, ruleKept, ruleMessage, ruleReminder, saysNothing } from '@archie/triggers';
import { Refused } from '@archie/web';
import { createConnectLink, isInvited, isTheirs } from '@archie/web/access';
import { channelNote, createChannelNotes, previewWithoutNote, takeNote } from './channel-note.js';
import { createAskedMemory, memoryNote, previewWithoutMemory, takeMemory } from './asked-memory.js';
import { createHandOffs, previewWithoutHandOffs, takeHandOffs, UNASKED } from './hand-offs.js';
import { createAskedWakes, previewWithoutWakes, takeWakes, wakesNote } from './asked-wakes.js';
import { quietNote, voiceNote } from './voice.js';
import { channelReader, linkedSources, ROUND_MS, ROUNDS } from './channels.js';
import { createCheckIns } from './check-ins.js';
import { createSuggestions } from './suggestions.js';
import { createCleanTools } from './clean-tools.js';
import { cantOpen, dropGone, fetchFiles, saidWith, tooMany, wordsOf } from './files.js';
import { keepForDigest } from './digest.js';
import { createEventAnswers } from './event-answers.js';
import { isAbout } from './rule-about.js';
import { createGuests } from './guests.js';
import { createJoins } from './joins.js';
import { ownSurfaces, sourceLook } from './own-surfaces.js';
import { createDeleteAccount } from './steps/delete-account.js';
import { lookBack, lookBackNote, lookedBack, previewWithoutLookBack, takeLookBack } from './look-back.js';
import { botSince, chatKey, createTalk, keepWhole as forTalk, placeOf, sessionSince, PRIVATE, RECALL, talkContext, threadOf } from './talk.js';
import { STEPS } from './steps/index.js';
import { quotaReset } from './steps/limits.js';

/** This attempt isn't ours any more: do nothing about it, and tell nobody. */
class ClaimLost extends Error {}
/** The answer was made from a channel that may not be read any more (or it can't be made sure): it isn't sent. */
class ChannelsOver extends Error {}
/** What came up was found with a sign-in that isn't there any more, or not for this bot: nothing of it is told, to Claude or to anybody. */
class NewsOver extends ChannelsOver {}
/** Somebody wrote it where the bot isn't, or its owner can't read, any more: Claude doesn't get it. */
class RuleOver extends Error {}
/** Why rule_pass (packages/db/src/rule-pass.js) passed nothing on. */
const PASS_FAILED = { deaf: 'no longer heard there', left: 'not heard or read there', off: 'may not hand work to others', gone: 'no such bot any more', home: 'that bot has no direct messages', full: 'that bot had enough for today' };
/** Whoever it is for was taken off the list meanwhile, or may not have the tools it holds. Handled like a lost claim: what runs is stopped, and nothing more goes out. */
class NotInvited extends ClaimLost {}
/** A step no longer wants this run to start. */
/** Where the earlier messages came from is not the bot's any more, or a file is not there any more, so the run starts again without what was read. */
class ContextOver extends Error {}
/** What the bot is told to be was saved anew right before the start, so its AGENTS.md is written again first. */
class Resaved extends Error {}
/** A job from another bot, where tools work without asking: it isn't started. */
class Unasked extends Error {}
/** One whose owner switched handing over off before it began. */
class SwitchedOff extends Error {}
class NotReady extends Error { constructor(step) { super('not ready'); this.step = step; } }
const READY_TRIES = 3;
const EMOJI_WAIT_MS = 3000;

/** Its owner asked for the run to be stopped. */
class Stopped extends Error { constructor() { super('stopped'); } }

const MAX_TRIES = 10;
/** What a message is about, for a rule, waits no longer than this for a full machine or a plan at its limit. */
const JUDGE_WAIT_MS = 10 * 60_000;
const WORKING = 'On it…';
const SAY = {
  interrupted: 'I was interrupted and may have done only part of this. Send it again if you still need it.',
  stopped: 'Stopped. I may have done part of it already.',
  not_begun: 'Stopped before I started.',
  stuck: "I couldn't start: something from before may still be running on your machine. Try again in a few minutes.",
  failed: 'Something went wrong on my side and I could not finish this. Try again in a few minutes.',
  broke_off: { max_turns: 'I hit my step limit before finishing this.', timeout: 'I ran out of time before finishing this.' }, // by the runner's reason
  heard: 'Got it.',
  old_machine: 'Your machine needs an update before I can work. Open this and press the button:',
  // Kept instead of an answer that isn't: the next message must not find that nothing was said, and their page shows it too.
  from_channels: '(My answer here came from what I read in chat channels, so it isn\'t kept. I can look there again.)',
  from_outside: '(I sent a message here about something that came in from outside. What was in it isn\'t kept.)',
  no_look_back: "I looked through what we said before, but couldn't finish an answer. Ask me again, maybe with a detail of it.",
  no_answer: "I couldn't finish looking through the channels for this. Ask me again, maybe about one channel.",
  channels_over: "I can't read one of the channels I looked at any more, so I left out my answer. Ask me again.",
  no_links: 'Something arrived at a private link of mine, but I can’t work on those right now, so I left it.',
  no_events: 'Something you asked me to look for came up, but I can’t work on that right now, so I left it. Look in your mail, on GitHub or in your calendar yourself.',
  no_channels: "I can't answer you in channels right now. Send me a direct message instead.",
  not_there: "I can't post this where you asked for it, so here it is:",
  unclear: "I couldn't check which channel you wrote to me in, so I left your message there unanswered. Send it again in a few minutes.",
  practice: 'A practice run, without my notes and connected tools:',
  no_passed: 'Another bot of yours passed me a message, but I can’t work on those right now, so I left it.',
  no_practice: "I can't do a practice run right now. You can still allow or decline the schedule.",
  no_room: "I'm busy, I'll start as soon as there's room.",
  key_pending: "Your API key is still being changed on your machine. Open this to finish that:",
};
// To a bot doing a schedule its owner is only trying out (packages/db/src/asked-practice.js). It can change nothing: it works as in a channel, in an empty folder, and has no connected tools.
const PRACTICE_NOTE = `\n\n(archie: This is a practice run. Your user is about to set this as a schedule and wants to see what they would get. Do it now and write the answer you would send on the day. Only your user reads it. In a practice run you don't have your notes, your files or the tools your user connected; on the day you may have them. Where the task needs one of these, or changes or sends something, don't make anything up: say in one line what you would do there on the day.)`;
const NEW_BOT = {
  name_taken: (n) => `You already have a bot called ${n}.`, too_many_bots: () => 'You have the most bots you can have. Delete one first with /archie delete <name>.',
  no_machine: () => 'You need a machine first. Write to me and I\'ll send you a link.', bad_name: () => 'That name can\'t be used.', bad_job: () => 'Say what the bot should do.',
  no_such_bot: (n) => `I can't find ${n} any more.`, too_long: () => 'That was too long.', bad_value: () => 'That can\'t be used.', bad_field: () => 'That can\'t be changed.',
  changed_since: (n) => `${n} was changed somewhere else before I got to it, so I left it as it is. Open the form again with /archie settings ${n}.`,
};

/**
 * @param {object} o
 * @param {object} o.db
 * @param {ReturnType<import('@archie/provision').createProvisioner>|null} o.provisioner   null or not approved: nothing is taken
 * @param {ReturnType<import('@archie/web').createOnboarding>} o.onboarding
 * @param {Record<string, import('@archie/core').Surface>} o.surfaces
 * @param {string} o.origin
 * @param {{ open(userId: string): Promise<boolean>, direct(userId: string): Promise<boolean> }|null} [o.tools]  the connected tools: who may have them, and whether a sandbox holds them itself
 * @param {(who: { surface: string, externalUserId: string }) => boolean} [o.allowed]   allowList() in packages/core; without it, nobody
 * @param {ReturnType<typeof import('@archie/connectors').createLook>|null} [o.events]  the looks for something new in a tool, when that is on
 * @param {(who: { surface: string, externalUserId: string }) => boolean} [o.watchAllowed]
 * @param {import('@archie/core').CreateStep[]} [o.steps]
 * @param {ReturnType<import('@archie/core').createPush>} [o.push]   sends a notification to a phone; without it there are none
 * @param {boolean} [o.cleanTools]  take what direct tools left behind out of every sandbox (clean-tools.js)
 * @param {(event: string, fields?: Record<string, string>) => void} [o.log]
 */
export function createWorker({ db, provisioner, onboarding, surfaces, origin, vault, revokers, discordApps = null, slackApps = null, discordVault = null, ownApps = false, profileWrites = false, push = null, grants = null, tools = null, events = null, cleanTools = false, allowed = () => false, watchAllowed = allowed, steps: makers = STEPS, log = () => {}, slots = 10, pollMs = 1000, leaseMs = 60_000, editMs = 1500, retryMs = 30_000, roomMs = 15_000, stopMs = 1500 }) {
  const rows = async (sql, params) => (await db.query(sql, params)).rows;
  /** Where an answer goes out: the shared surface, or a bot's own Discord app (`to.via`). */
  // With own apps off nothing goes out through one, but the vault stays: deleting an account still deletes its saved tokens.
  const surfaceOf = ownSurfaces({ db, vault: ownApps ? discordVault : null, surfaces, origin, log });
  // With the tool relay on, a run's own time stops while a card waits for the person (provision/clock.js); off, nothing changes.
  const waited = grants ? async (runId) => (await rows('SELECT run_waited_ms($1) AS ms', [runId]))[0]?.ms ?? 0 : undefined; // the same count the relay uses (a function in the database)
  const LEASE = `now() + ${Number(leaseMs)} * interval '1 millisecond'`;
  const deleteAccount = createDeleteAccount({
    db, provisioner, vault, discordVault, revokers, log,
    tell: async (target, text) => surfaces[target.surface]?.dm(target, text),
  });
  /**
   * May this run's person still use archie, through the chat account it is for? The one that wrote, or the one a background run's answer goes to.
   * Another account of theirs that may is not enough, and neither is one that may but isn't theirs any more: it was disconnected while this waited. A channel, or a run from before the account was kept, has none: then any of theirs.
   */
  const reaches = async (userId, to, tx) => !to?.externalUserId || (await allowed(to, tx) && await isTheirs(tx ?? db, userId, to));
  const hears = async (run) => await isInvited(db, run.user_id, allowed) && await reaches(run.user_id, run.to);
  /**
   * Is what this run was given still its person's to use? A tool that is in the sandbox itself is asked for nowhere else while the run goes on, so
   * when the person may not have tools any more, the run ends. Once seen with such a tool it counts as having it: the sandbox may still hold it.
   */
  const keepsTools = async (run) => {
    if (!tools) return true;
    const open = await tools.open(run.user_id);
    if (open) run.tooled ||= await tools.direct(run.user_id);
    return open || !run.tooled;
  };
  /** Something said when the claim is given back already: only while `may` says yes, asked again before every try. */
  const sayWhile = async (may, send) => { if (await may()) await send({ check: async () => { if (!await may()) throw new NotInvited(); } }); };
  const sayTo = (run, send) => sayWhile(() => hears(run), send);
  const botsOn = !!provisioner?.approved && Object.keys(surfaces).length > 0;
  // A practice run gets none of the person's tools. Without the relay the sandbox's way out adds the keys by itself, also of one that is connected
  // while the run goes on, for another bot in the same sandbox: then there are none, whatever is connected now.
  const practises = !tools || !!grants;
  // Whether a run can be kept from the bot's notes and from its owner's tools, as one is that somebody else's words set off.
  const closes = provisioner?.closesNotes === true && provisioner.closesWeb === true && !!grants;
  const steps = makers.map((make) => make({ db, surfaces, surfaceOf, origin, log, allowed, watchAllowed, provisioner, profileWrites, push, practises, events }));
  /** Each step's part, in turn. A hold ends it: the run isn't for the steps after that yet. */
  async function each(part, ...args) {
    for (const step of steps) {
      try {
        const said = await step[part]?.(...args);
        if (part === 'beforeRun' && (said?.notBefore || typeof said?.reply === 'string')) return said;
      } catch (err) { log('step failed', { step: step.name, part, ...dbError(err) }); }
    }
    return null;
  }
  const others = { rows, provisioner, surfaceOf, invited: (userId) => isInvited(db, userId, allowed), LEASE, log };
  const talk = createTalk({ rows });
  const calls = createApprovals({ db });
  /** archie's own words, or the bot's, and under them what the run sent without asking: said however the run ended. */
  const withSent = async (run, text) => [text, await calls.withoutAsking(run.id).catch((err) => { log('not said what was sent without asking', { run: run.id, ...dbError(err) }); return ''; })].filter(Boolean).join('\n\n');
  const [guests, joins] = [createGuests({ ...others, talk, grants }), createJoins({ ...others, talk })];
  const checkIns = createCheckIns({ ...others, talk, reaches });
  const suggestions = createSuggestions({ ...others, talk, tools: grants ? tools : null, origin });
  const askedWakes = createAskedWakes({ rows, provisioner, log, events, closes });
  const eventAnswers = createEventAnswers({ rows, provisioner, events, log });
  const askedMemory = createAskedMemory({ rows, provisioner, talk, log });
  const channelNotes = createChannelNotes({ rows, provisioner, log });
  // Without the relay a tool is in the sandbox itself, for all of a person's bots, and nobody is asked about its calls.
  const unasked = async (userId) => !!await tools?.direct(userId);
  const openHandOffs = createHandOffs({ rows, unasked, log });
  const busy = new Set();
  let running = false;
  let timer = null;

  /**
   * Keep a claimed row while fn(claim) works.
   * claim: { id, signal, check(tx) }. check() throws ClaimLost unless it is certainly still ours; signal aborts when it isn't. In a transaction
   * it asks through that (tx), as there may be no other connection, and the claim stays ours until that is over.
   * wanted: is it still for somebody who may use archie? Asked before every renewal; false ends it as a lost claim does. When that cannot be
   * read nothing is renewed, so the work ends when the claim does, though the database would still extend it.
   */
  async function claimed(table, { id, claim_id: claimId, user_id: userId, kind }, from, fn, wanted = async () => true) {
    const lost = new AbortController();
    const gone = (why = new ClaimLost()) => { if (!lost.signal.aborted) lost.abort(why); return lost.signal.reason; };
    // A little before the database does, measured from before the request.
    const late = () => Date.now() > from + leaseMs * 0.8;
    const renew = async (tx) => {
      const ask = tx ? async (sql, params) => (await tx.query(sql, params)).rows : rows;
      const asked = Date.now();
      if (!await wanted(tx)) throw gone(new NotInvited());
      const ok = kind === 'delete_user' // a deletion's claim is the database's to give and to keep (packages/db/src/runtime.js)
        ? (await ask('SELECT account_deletion_renew($1, $2, $3, $4) AS ok', [userId, id, claimId, Math.ceil(leaseMs)]))[0].ok
        : (await ask(`UPDATE ${table} SET lease_until = ${LEASE} WHERE id = $1 AND claim_id = $2 AND status = 'running' AND lease_until > now() RETURNING 1`, [id, claimId])).length > 0;
      if (ok && !tx) from = Math.max(from, asked); // a transaction may still be undone
      return ok;
    };
    const check = async (tx) => {
      const verified = !lost.signal.aborted && await renew(tx).catch((err) => {
        if (err instanceof ClaimLost) return false;
        log('work claim check failed', { id, ...dbError(err) });
        return false;
      });
      if (!verified || lost.signal.aborted || late()) throw gone();
    };
    const beat = setInterval(() => {
      if (late()) gone();
      else renew().then((ok) => { if (!ok) gone(); }, () => {});
    }, leaseMs / 8);
    try { return await fn({ id: claimId, signal: lost.signal, check }); } finally { clearInterval(beat); }
  }
  const signInLink = async (userId, { surface, workspaceId, externalUserId = null }) => {
    if (!SIGN_IN_SURFACES.includes(surface)) return null;
    const [who] = await rows(`SELECT external_user_id AS id FROM identities WHERE user_id = $1 AND surface = $2 AND workspace_id = $3
      AND ($4::text IS NULL OR external_user_id = $4) ORDER BY created_at LIMIT 1`, [userId, surface, workspaceId, externalUserId]);
    if (!who) return null;
    const url = await createConnectLink(db, { origin, surface, workspaceId, externalUserId: who.id });
    return url ? { to: { surface, externalUserId: who.id }, url } : null;
  };
  async function sendLink(run, why, claim) {
    const l = await signInLink(run.user_id, run.to);
    if (!l) return false;
    const check = async () => { await claim.check(); if (!await allowed(l.to)) throw new NotInvited(); };
    await check();
    await (await surfaceOf(run.to)).dm(l.to, `${why}\n${l.url}\nIt works once, for 15 minutes, and only for you.`, { check });
    return true;
  }

  /** What is needed of a run. `to`: where its answer goes. A run nobody asked for has no reply_to, so to the bot's home, or to the channel its wake was asked for in (wake.to): whereTo.
   * wake.say: its words are only to be said, without Claude. wake.from: for a reminder by a rule, where the message is that it is about. */
  const RUN = `id, user_id, bot_id, trigger_kind, trigger_id, event, reply_to, attempts, waits, claim_id, created_at, wake_unstarted, handed_path, handed_stopped, handed_revoked, stop_asked_at IS NOT NULL AS stopping,
    coalesce(reply_to, (SELECT home_channel FROM bots WHERE bots.id = runs.bot_id)) AS "to",
    (SELECT jsonb_build_object('to', t.spec->'to', 'say', t.spec->'say', 'from', t.spec->'from') FROM triggers t WHERE t.id = runs.trigger_id) AS wake,
    (SELECT jsonb_build_object('name', name, 'displayName', display_name, 'icon', icon, 'avatarId', avatar_id) FROM bots WHERE bots.id = runs.bot_id) AS bot`;
  /** The channel a wake was asked for in, while the bot may write there and can keep its notes out of it. Otherwise it is for its owner alone, at the bot's home; never the other way round. */
  async function whereTo(run) {
    const there = run.reply_to ? null : run.wake?.to;
    if (!there || (!run.wake.say && provisioner.closesNotes !== true)) return run.to;
    return await staysThere(there) ? there : run.to;
  }
  /** Is it clear which channel that is? One kept before archie was careful about it can name a Discord thread as its channel, and then what was chosen for the real one isn't found. */
  const clearWhere = async (surface, to) => !to.channelId || to.private === true || await surface.placed?.(to) !== false;
  /** May it still go to that channel: the bot's app is there, answers in channels, it is clear which one it is, and whoever asked is still in it. What can't be asked is a no: it goes to them alone. */
  async function staysThere(there) {
    try {
      const surface = await surfaceOf(there);
      return !!surface && await surface.inChannels?.() !== false && await clearWhere(surface, there) && await surface.ownerThere?.(there) !== false;
    } catch (err) { log('channel not checked', dbError(err)); return false; }
  }
  /** Does the bot still hear channels through the app a message came in by: that installation is there, channels are on, and it is clear which channel that was. What can't be told is a no. */
  async function hearsThere(to) {
    try {
      const surface = await surfaceOf(to);
      return !!surface && await surface.inChannels?.() !== false && await clearWhere(surface, to);
    } catch (err) { log('channel not checked', dbError(err)); return false; }
  }
  /** May others be written to there, as far as the company goes? Asked now: a channel can have been shared since a message was heard. Not knowing is a no. Discord has no such channels. */
  async function internalThere(to) {
    try {
      const surface = await surfaceOf(to);
      return !!surface && (!surface.internal || await surface.internal(to) === true);
    } catch (err) { log('channel not checked', dbError(err)); return false; }
  }
  /** Can that person read the channel or thread a message was written in, with any account of theirs there? Only a clear yes is one, for an account that is still theirs once it comes. That account, or false. */
  async function readsThere(userId, { surface: name, workspaceId, react, ...to } = {}) {
    try {
      const surface = await surfaceOf({ surface: name, workspaceId, ...to });
      const accounts = async () => (await rows('SELECT external_user_id AS id FROM identities WHERE user_id = $1 AND surface = $2 AND workspace_id = $3', [userId, name, name === 'discord' ? '' : workspaceId])).map(({ id }) => id);
      for (const id of await accounts()) if (await surface?.ownerThere?.({ ...to, channelId: react.channelId, externalUserId: id }) === true && (await accounts()).includes(id)) return id;
    } catch (err) { log('channel not checked', dbError(err)); }
    return false;
  }
  /** To a message somebody wrote. Good to have, no more. Ask first whether they can read it there. */
  const linkOf = async (to) => {
    try { return await (await surfaceOf(to))?.linkTo?.(to) ?? null; } catch (err) { log('no link for a rule', dbError(err)); return null; }
  };
  const post = async (to, text, claim) => (await surfaceOf(to))[to.threadId ? 'reply' : to.channelId ? 'post' : 'dm'](to, text, claim);

  async function takeRun() {
    // The oldest message of each bot first, also when that one has to wait: an answer may build on the one before. A run
    // nobody is waiting for doesn't hold up others while it has to. The database allows one running run per bot.
    // A verified credential change invalidates only quota-related holds.
    // One its owner stopped has nothing to wait for, not even for their bots to be turned back on: it is taken only to end it and say so.
    // The lock on the account: once pausing has answered, nothing that was still queued starts (pauseBots). Held by something else just now: next time.
    const due = (r) => `(${r}.stop_asked_at IS NOT NULL OR (u.paused_at IS NULL AND (${r}.not_before IS NULL OR ${r}.not_before <= now() OR ${r}.quota_hold_epoch <> u.quota_epoch)))`;
    const taken = await rows(
      `UPDATE runs SET status = 'running', started_at = now(), claim_id = $1, lease_until = ${LEASE}, attempts = attempts + 1, quota_hold_epoch = NULL
       WHERE id = (SELECT r.id FROM runs r JOIN bots b ON b.id = r.bot_id AND b.deleted_at IS NULL
         JOIN users u ON u.id = r.user_id AND u.deleting_at IS NULL
         WHERE r.status = 'queued' AND (r.reply_to IS NOT NULL OR b.home_channel IS NOT NULL) AND ${due('r')}
           AND NOT EXISTS (SELECT 1 FROM runs o WHERE o.bot_id = r.bot_id AND (o.status = 'running' OR (o.status = 'queued' AND (u.paused_at IS NULL OR o.stop_asked_at IS NOT NULL) AND (o.created_at, o.id) < (r.created_at, r.id)
             AND (o.reply_to IS NOT NULL OR (b.home_channel IS NOT NULL AND ${due('o')})))))
         ORDER BY r.created_at, r.id LIMIT 1 FOR UPDATE OF r SKIP LOCKED FOR SHARE OF u SKIP LOCKED)
       RETURNING ${RUN}`, [randomUUID()]).catch((err) => { if (err.code === '23505') return []; throw err; });
    return taken[0] ?? null;
  }

  /** Close a run without a result, and only then tell the steps: if it is someone else's by now, they do both.
   * kept: { place, text, era, said, thread }, what it said and, if it was asked something, what and where, kept by the statement that ends the run, so with the same time: that is how the page knows they belong together.
   * over: the key of the conversation it broke in. Its session doesn't have this exchange, and may be what's broken: the next message starts a new one, which is given what is kept. Also without a place, when nothing is kept as they weren't told.
   * orStopped: when its owner stopped it up to this very moment, it ends as stopped instead. Says what it ended as. */
  async function end(run, claim, { status, reason, kept = null, orStopped = false }) {
    const as = (n, stopped) => (orStopped ? `CASE WHEN stop_asked_at IS NULL THEN $${n} ELSE '${stopped}' END` : `$${n}`);
    const END = `UPDATE runs SET status = ${as(3, 'cancelled')}, error = ${as(4, 'stopped')}, finished_at = now(), lease_until = NULL WHERE id = $1 AND claim_id = $2 AND status = 'running' AND lease_until > now()`;
    const ended = [run.id, claim.id, status, reason];
    const closed = await (async () => {
      if (kept) {
        try {
          return await rows(`WITH done AS (${END} RETURNING user_id, bot_id, status, error), since AS (${botSince('(SELECT bot_id FROM done)', '$7')}),
            k AS (INSERT INTO talk (user_id, bot_id, place, thread, said, answer, tools) SELECT done.user_id, done.bot_id, $5, $8, $9, $6, since.tooled FROM done JOIN since ON since.id = done.bot_id WHERE $5::text IS NOT NULL),
            t AS (UPDATE threads t SET session_id = NULL, updated_at = now() FROM since WHERE t.surface = $10 AND t.workspace_id = $11 AND t.channel_id = $12 AND t.thread_id = $13 AND t.user_id = $14 AND t.bot_id = since.id)
            SELECT status, error FROM done`, [...ended, kept.place, kept.text, kept.era, kept.thread ?? null, kept.said ?? null, ...(kept.over ?? [null, null, null, null, null])]);
        } catch (err) { log('what was said not kept', { run: run.id, ...dbError(err) }); }
      }
      return rows(`${END} RETURNING status, error`, ended);
    })();
    if (!closed.length) throw new ClaimLost();
    const was = { status: closed[0].status, reason: closed[0].error };
    await each('afterRun', run, was);
    return was;
  }

  /** When to ask for room again. Our own limit costs nothing to ask about; Archil is asked less and less often. */
  const roomDelay = (err, waits) => (err.byArchil ? Math.min(roomMs * 2 ** Math.min(waits, 8), 10 * 60_000) : roomMs);

  async function finishUnstarted(run, claim, delay, exhausted) {
    const [{ status }] = await rows('SELECT finish_unstarted_run($1, $2, $3, $4, $5) AS status',
      [run.id, claim.id, run.trigger_id, delay, exhausted]);
    if (status === 'cancelled' || status === 'failed') {
      await each('afterRun', run, { status, reason: status === 'cancelled' ? 'wake cancelled' : 'stuck' });
    }
    return status;
  }

  /**
   * A bot's AGENTS.md is what is saved for it before it starts, whoever saved it and whether or not they could write it. written: the version of its row
   * (any change makes a new one) that this process wrote last; the file is never older than that, as every write is of what is saved once it is its turn.
   */
  const written = new Map();
  const savedNow = async (botId) => (await rows('SELECT xmin::text AS version, name, display_name, personality, greeting, job FROM bots WHERE id = $1', [botId]))[0];
  const upToDate = async (botId) => written.get(botId) === (await savedNow(botId))?.version;
  async function writeSaved(run, claim) {
    if (await upToDate(run.bot_id)) return;
    let version;
    try {
      await provisioner.writeAgents(run.user_id, run.bot_id, async () => {
        const b = await savedNow(run.bot_id);
        version = b.version;
        return renderAgents({ name: b.name, displayName: b.display_name, personality: b.personality, greeting: b.greeting, job: b.job });
      }, { claim: claim.check });
    } catch (err) {
      if (err instanceof ClaimLost || err instanceof MachineLimitError) throw err;
      throw new UnresolvedRunError('AGENTS.md not written', { cause: err }); // tried again like any start that has to wait, and never answered as it was before
    }
    written.set(run.bot_id, version);
  }

  /** The bot's "working" sign (Slack's "is thinking…", Discord's typing) goes away however the run ends. */
  async function doRun(run, claim) {
    const working = { stop: null };
    const stop = new AbortController();
    const asked = () => { if (!stop.signal.aborted) stop.abort(new Stopped()); };
    if (run.stopping) asked();
    const marked = async () => { if (!stop.signal.aborted && (await rows('SELECT 1 FROM runs WHERE id = $1 AND claim_id = $2 AND stop_asked_at IS NOT NULL', [run.id, claim.id])).length) asked(); };
    const look = setInterval(() => { marked().catch(() => {}); }, stopMs); // asked again soon
    try { return await runOnce(run, claim, working, stop.signal, marked); } finally { clearInterval(look); await working.stop?.(); }
  }

  /** stop: aborts once its owner asked for the run to be stopped. The claim stays ours then: what is running is ended first, and they are told. marked: looks now whether they did. */
  async function runOnce(run, claim, working, stop, marked) {
    // Everything posted for a bot's run, its notices too, shows "archie · <bot name>" and the bot's icon where the
    // surface can (Slack, once the install has chat:write.customize); the prefix keeps it plainly archie's.
    const home = run.to;
    run.to = await whereTo(run);
    const shownAs = (place) => (run.bot ? { ...place, as: botIdentity(run.bot, origin) } : place);
    const to = shownAs(run.to);
    const asked = !!run.reply_to;
    const wokenThere = run.to !== home; // a wake, in the channel it was asked for in: its owner is told by name
    const practice = asked && run.event?.kind === 'practice'; // of a schedule that isn't saved: answered where its owner pressed Try it now, with nothing it could change, and not kept
    let elsewhere = !!(!asked && run.wake?.to && !wokenThere); // it comes to the bot's home instead
    const surface = await surfaceOf(to);
    if (!surface || !await hears(run)) {
      await end(run, claim, { status: 'cancelled', reason: surface ? 'not invited' : 'no such surface' });
      return;
    }
    if (asked) {
      // Before anything there is read or written. When Discord can't be asked now, what they wrote waits, but not for ever: the bot's next message waits behind it. So each time is a try, and after the last one they are told in private. Stopped, it is over, and nothing is said where it isn't clear: a stopped run doesn't wait (takeRun).
      const clear = await clearWhere(surface, run.to).catch((err) => { log('channel not checked', dbError(err)); return null; });
      if (clear === null) {
        const waiting = run.attempts < MAX_TRIES && await rows(`UPDATE runs SET status = 'queued', not_before = now() + $3 * interval '1 millisecond', started_at = NULL, claim_id = NULL, lease_until = NULL
          WHERE id = $1 AND claim_id = $2 AND status = 'running' AND stop_asked_at IS NULL RETURNING 1`, [run.id, claim.id, retryMs]);
        if (waiting.length) return;
        const { status } = await end(run, claim, { status: 'failed', reason: 'channel not checked', orStopped: true }); // first, so that the next one needn't wait for the telling
        if (status === 'failed') await sayTo(run, (o) => surface.dm({ ...to, channelId: undefined, threadId: undefined }, SAY.unclear, o)).catch((err) => log('could not tell', { run: run.id, ...dbError(err) }));
        return;
      }
      if (!clear) { await end(run, claim, { status: 'cancelled', reason: 'not clear which channel' }); return; }
    }
    await claim.check();
    const endOff = () => end(run, claim, { status: 'cancelled', reason: 'hand-offs switched off' });
    // Something a rule of another bot passed on has handed_stopped from the start, for versions before this one (packages/db/src/rule-pass.js), so there only the other mark counts.
    // The same for what archie tells in fixed words (due.js).
    const plain = !asked && ['watch', 'event'].includes(run.trigger_kind) && isPlain(run.event); // without Claude
    if (plain || (run.trigger_kind === 'hook' && run.event?.passed === true) ? run.handed_revoked : run.handed_stopped) { await endOff(); return; } // it was held when that happened, and put back
    const reminder = !asked && run.wake?.say === true && typeof run.event?.text === 'string';
    const rule = run.trigger_kind === 'rule';
    const decision = reminder || rule || plain || stop.aborted ? null : await each('beforeRun', run); // those are about starting Claude, and these don't
    if (decision?.notBefore) {
      // Not a try. Never at once again, so that a date that has passed can't keep the worker busy.
      const at = new Date(Math.max(new Date(decision.notBefore).getTime() || 0, Date.now() + pollMs));
      await rows(`UPDATE runs SET status = 'queued', not_before = $3, quota_hold_epoch = $4,
        attempts = attempts - 1, started_at = NULL, claim_id = NULL, lease_until = NULL
        WHERE id = $1 AND claim_id = $2 AND status = 'running'`, [run.id, claim.id, at, decision.quotaEpoch ?? null]);
      return;
    }
    // What its owner writes where only they read the answer is one chat, on whatever service: one session. Anywhere else each thread has its own.
    const chat = asked && !practice && run.event?.kind === 'message' && placeOf(to) === PRIVATE;
    const key = chat ? chatKey({ userId: run.user_id, botId: run.bot_id }) : asked && !practice ? [to.surface, to.via ? `${to.via}#${to.gen}` : to.workspaceId, to.channelId, to.threadId, run.user_id] : [null, null, null, null, run.user_id];
    const THREAD = 'threads.surface = $1 AND threads.workspace_id = $2 AND threads.channel_id = $3 AND threads.thread_id = $4 AND threads.user_id = $5';
    const era = await talk.era(run.bot_id); // before anything is read for it, its session too
    // Its session may have read mail, and then isn't gone on with once the bot can't any more. Asked again right before each start (stillItsChat).
    const READS_MAIL = readsMailSql({ userId: '$5::uuid', botId: '$6::uuid', runId: 'NULL::uuid' }); // as of now: not what this run got at before a retry
    const [thread] = chat ? await rows(`WITH now AS (SELECT ${READS_MAIL} AS mail)
      INSERT INTO threads (surface, workspace_id, channel_id, thread_id, user_id, bot_id, mail)
        SELECT $1, $2, $3, $4, u.id, $6::uuid, now.mail FROM users u, now WHERE u.id = $5::uuid AND u.deleting_at IS NULL
      ON CONFLICT (surface, workspace_id, channel_id, thread_id, user_id) DO UPDATE SET mail = excluded.mail, updated_at = now(), bot_id = excluded.bot_id,
        session_id = CASE WHEN threads.bot_id = excluded.bot_id AND (excluded.mail OR NOT threads.mail) THEN threads.session_id END
      RETURNING session_id, told`, [...key, run.bot_id]) : await rows(`SELECT session_id FROM threads WHERE ${THREAD} AND bot_id = $6`, [...key, run.bot_id]);

    // One message that shows what the bot is saying, at most one edit at a time, and the reply in the end.
    let shown = null;
    let wanted = null;
    let editing = null;
    let nextAt = 0;
    let notable = false; // may what its owner wrote go into its notes from here (channel-note.js)?
    let hands = null; // for a bot that may hand work to its owner's other bots (hand-offs.js)
    let reader = null; // for a bot that may read other channels for its owner (channels.js)
    let maybe = null; // the last edit Slack gave no clear answer to: { text, err }
    const show = (text) => {
      const back = chat ? previewWithoutLookBack : String;
      if (reader?.looked) return; // made from other channels: only the answer is shown, and asked about right before
      const preview = previewText((hands ? previewWithoutHandOffs : String)((notable ? previewWithoutNote : String)(previewWithoutMemory(previewWithoutWakes(reader ? previewWithoutRequests(back(text)) : back(text)))))); // a reaction line, [wakes] or [memory] isn't shown, nor half of one, nor what it asks archie
      if (!preview) return;
      wanted = surface.parts(preview)[0];
      editing ??= (async () => {
        while (wanted !== null && shown && !claim.signal.aborted) {
          const pause = nextAt - Date.now();
          if (pause > 0) await new Promise((r) => { setTimeout(r, pause); });
          const now = wanted;
          wanted = null;
          nextAt = Date.now() + editMs;
          if (now && !claim.signal.aborted) await surface.edit(shown, now, claim).catch((err) => { if (!err.refused) maybe = { text: now, err }; }); // only a preview
        }
      })().finally(() => { editing = null; });
    };
    /**
     * The same edit twice does no harm, so it is tried again unless Slack says no. After a try without a clear answer
     * the text may be there already, so a later no doesn't count: the answer would be posted twice.
     */
    const finalEdit = async (text, o) => {
      let unclear = maybe?.text === text ? maybe.err : null;
      for (let i = 0; ; i++) {
        await claim.check();
        try { return await surface.edit(shown, text, o); } catch (err) {
          if (over(err)) throw err;
          if (!err.refused) unclear = err;
          if (!unclear || i >= 3) throw unclear ?? err;
          await new Promise((r) => { setTimeout(r, editMs * 2 ** i); });
        }
      }
    };
    const over = (err) => err instanceof ClaimLost || err instanceof ChannelsOver || err instanceof Stopped;
    /** o: what is asked before each request (guarded below). */
    let buttons = null; // those of a reminder, in its owner's own messages
    let begun = false; // some of the answer is there, or may be
    /** Right before every request that sends it, a second try as well: "Tomorrow" goes by when it was sent, and opening the messages or being told to wait can take a while. */
    const sending = async (x) => {
      if (x?.opening) return;
      await rows('UPDATE reminder_cards SET sent_at = clock_timestamp() WHERE run_id = $1 AND pressed IS NULL', [run.id])
        .catch((err) => log('reminder time not kept', { run: run.id, ...dbError(err) })); // it has the time it was written down, moments ago
    };
    const answer = async (text, o = claim) => {
      begun = false;
      await stopWorking();
      wanted = null;
      await editing;
      const [head, ...more] = surface.parts(elsewhere ? `${SAY.not_there}\n${text}` : practice ? `${SAY.practice}\n${text}` : text);
      let failure = null;
      // The claim is looked at before everything that is sent: waiting for Slack can take longer than it lasts.
      // Without a clear answer the part may be there already, so it isn't sent again, and the rest is still worth posting.
      const put = async (part, how = o) => {
        if (wokenThere) {
          const notThere = () => Object.assign(new Error('not in that channel any more'), { refused: true });
          const { last } = how;
          // Right before every request, a second try as well. Asking the chat service takes a moment, so what archie itself knows is looked at after that.
          how = { ...how, last: async (x) => {
            if (!await staysThere(run.to)) throw notThere();
            if (!await hears(run)) throw new NotInvited();
            if (await surface.inChannels?.() === false) throw notThere();
            await last?.(x);
            await claim.check();
            await surface.fence?.(); // unlinked, or another app, while the chat service answered
            await how.final?.(x);
          } };
        }
        await claim.check();
        await (buttons ? surface.card(to, part, buttons, { ...how, single: true, last: async (x) => { await sending(x); if (o !== claim) await how.last?.(x); } }) : post(to, part, how)).catch((err) => {
          if (over(err) || err.refused) throw err;
          failure ??= err;
        });
        begun = true;
      };
      if (!shown) await put(head, wokenThere && run.to.externalUserId ? { ...o, mention: run.to.externalUserId } : o);
      else {
        await finalEdit(head, o).catch((err) => {
          if (over(err)) throw err;
          // Only if the edit was refused: after any other failure it may be there already.
          if (err.refused) return put(head);
          failure = err;
        });
      }
      for (const part of more) await put(part);
      if (failure) throw failure;
    };
    /** Before the answer: Discord would show typing under it until the next repeat. */
    const stopWorking = async () => { const stop = working.stop; working.stop = null; await stop?.(); };
    const tell = async (text, o) => {
      try { await answer(text, o); return null; } catch (err) {
        if (over(err)) throw err;
        log('reply not delivered', { run: run.id, ...dbError(err) });
        if (!wokenThere || begun || !err.refused || !await surfaceOf(home)) return 'reply not delivered';
      }
      // The bot was taken out of that channel, say. Surely nothing of it is there, so its owner gets it at the bot's home.
      try {
        elsewhere = true;
        const other = await surfaceOf(home);
        for (const part of other.parts(`${SAY.not_there}\n${text}`)) {
          await claim.check();
          if (!await reaches(run.user_id, home)) throw new NotInvited();
          await post(shownAs(home), part, o?.final ? { ...claim, last: o.final } : claim);
        }
        return null;
      } catch (err) { if (over(err)) throw err; log('reply not delivered', { run: run.id, ...dbError(err) }); return 'reply not delivered'; }
    };

    /** Something on the way to the answer: it may fail, but isn't sent for a run that is someone else's by now. */
    const aside = async (send) => {
      await claim.check();
      return send().catch((err) => { if (err instanceof ClaimLost) throw err; return null; });
    };
    const onlySay = async (text) => {
      const delivery = await tell(text);
      await end(run, claim, { status: delivery ? 'failed' : 'succeeded', reason: delivery });
    };
    const place = placeOf(to);
    let started = false; // Claude, or it may be
    /** Nothing of it is running any more. */
    const stopped = async () => {
      log('run stopped', { run: run.id });
      const text = started ? SAY.stopped : SAY.not_begun;
      await tell(await withSent(run, text));
      if (!await closeCut(run, claim, place, text)) throw new ClaimLost();
      await each('afterRun', run, { status: 'cancelled', reason: 'stopped' });
    };
    /** For what asks about a stop itself, before Claude is started: it ends here then, and not only when the claim runs out. */
    const orStopped = async (work) => {
      try { return await work(); } catch (err) {
        if (!(err instanceof Stopped)) throw err;
        await claim.check();
        await stopped();
        return null;
      }
    };
    if (stop.aborted) { await stopped(); return; }
    if (typeof decision?.reply === 'string') { await onlySay(decision.reply); return; }
    /** From here on a wake that is cancelled isn't stopped (a rule's is, until it is sent: see sourceLook), and one that breaks off isn't started again. */
    const dispatch = async () => {
      await claim.check();
      const dispatched = await rows(`UPDATE runs SET wake_state = 'dispatched'
        WHERE id = $1 AND claim_id = $2 AND status = 'running' AND lease_until > now() AND wake_state IS NULL
        RETURNING id`, [run.id, claim.id]);
      if (!dispatched.length) throw new ClaimLost();
    };
    const saidAt = () => (elsewhere ? placeOf(home) : place); // for what is kept of the conversation there
    if (reminder) {
      await dispatch();
      const words = reminderText(run.event.text);
      // By a rule: a link to what it is about, if they can read it there now. Being able to when the rule was set off, days ago, or having written it themselves, is not enough.
      const { from } = run.wake;
      const open = async () => await hearsThere(from) && await readsThere(run.user_id, from);
      const may = !!from && await open();
      const source = from ? reminderSource({ open: may, link: may ? await linkOf(from) : null }) : '';
      const text = `${words}${source}`;
      // Not where others could press them. Noted first: a press can come as soon as it is there.
      if (!wokenThere && run.to.externalUserId && !run.to.channelId && surface.card && fitsReminder(surface, elsewhere ? `${SAY.not_there}\n${text}` : text)) {
        const [noted] = await rows(`INSERT INTO reminder_cards (run_id, user_id, bot_id, trigger_id, words, surface, workspace_id, external_user_id, next_at)
          SELECT r.id, r.user_id, r.bot_id, r.trigger_id, $3, $4, $5, $6, (SELECT t.next_run_at FROM triggers t WHERE t.id = r.trigger_id AND t.enabled)
          FROM runs r WHERE r.id = $1 AND r.claim_id = $2 AND r.status = 'running' RETURNING next_at`,
        [run.id, claim.id, run.event.text, run.to.surface, run.to.workspaceId ?? '', run.to.externalUserId]);
        if (!noted) throw new ClaimLost();
        buttons = reminderButtons(run.id, noted.next_at);
      }
      // Asked again right before every request, as the last thing. If they can't any more, it comes without the link.
      let closed = false;
      const still = async (x) => {
        await claim.last?.(x);
        await claim.check();
        if (!await open()) { closed = true; throw Object.assign(new Error('not in that channel any more'), { refused: true }); }
        stop.throwIfAborted();
        claim.signal.throwIfAborted();
      };
      let delivery = await (may ? tell(text, { ...claim, last: still }) : tell(text));
      if (closed) delivery = await tell(`${words}${reminderSource()}`);
      // Kept like all it says there, so that it knows what an answer to it is about. Not the link, which is only for who may read it then.
      await end(run, claim, delivery ? { status: 'failed', reason: delivery } : { status: 'succeeded', reason: null, kept: { place: saidAt(), text: forTalk(words), era } });
      return;
    }
    if (plain) {
      const { trigger_kind: kind, event } = run;
      // What came up in a tool is for its owner alone, and only while the tool is as it was when they allowed it. Asked again right before every request.
      if (kind === 'event' && place !== PRIVATE) { await onlySay(SAY.no_events); return; }
      const over = () => end(run, claim, { status: 'cancelled', reason: 'tool not there any more' });
      if (kind === 'event' && !await eventAnswers.stands(run)) { await over(); return; }
      await dispatch(); // from here on it isn't sent again
      const text = plainMessage(event);
      let gone = false;
      const still = async (x) => {
        await claim.last?.(x);
        // Nothing is waited for after this one.
        const look = await eventAnswers.last(run, claim);
        if (look?.stopping) await marked();
        stop.throwIfAborted();
        claim.signal.throwIfAborted();
        if (!look || look.stopping) throw new ClaimLost();
        if (!look.stands) { gone = true; throw Object.assign(new Error('tool not there any more'), { refused: true }); }
      };
      // In a channel more is asked before each request, and this comes after that.
      const sent = async () => (await keepForDigest(rows, run, claim, text, new Date(), { unlessStopped: true }) ? null : tell(text, { ...claim, [wokenThere ? 'final' : 'last']: still }));
      const delivery = await orStopped(async () => ({ failed: await sent() }));
      if (!delivery) return;
      if (gone) { await over(); return; }
      await end(run, claim, delivery.failed ? { status: 'failed', reason: delivery.failed } : { status: 'succeeded', reason: null, kept: { place: saidAt(), text: forTalk(plainKept(event)), era } });
      return;
    }
    /** For whatever works in the sandbox: over also when its owner stopped it. */
    const going = { signal: AbortSignal.any([claim.signal, stop]), check: async () => { stop.throwIfAborted(); await claim.check(); } };
    /** Is the message about what the rule is for? Only then it goes on. Everything else ends the run here, or puts it back for a short while: nothing was done for it yet. */
    let unjudged = false; // not yet, by an earlier try
    const judged = async () => {
      const { news } = run.event;
      const failed = async (reason) => { await end(run, claim, { status: 'failed', reason }); return false; };
      const waits = (ms) => Date.now() + ms < +new Date(run.created_at) + JUDGE_WAIT_MS; // after that it is old news: its page says that it didn't work
      const limits = steps.find((s) => s.name === 'limits');
      const held = await limits?.beforeRun?.(run).catch((err) => { log('step failed', { step: 'limits', part: 'beforeRun', ...dbError(err) }); return null; }); // as before any other start of Claude. The day's own starts aren't for rules: they have their limits (rule_fire)
      if (held) {
        const at = held.notBefore ? Math.max(+new Date(held.notBefore) || 0, Date.now() + pollMs) : Infinity;
        if (!waits(at - Date.now())) return failed('no Claude to judge it');
        await rows(`UPDATE runs SET status = 'queued', not_before = $3, quota_hold_epoch = $4, attempts = attempts - 1, started_at = NULL, claim_id = NULL, lease_until = NULL
          WHERE id = $1 AND claim_id = $2 AND status = 'running'`, [run.id, claim.id, new Date(at), held.quotaEpoch ?? null]);
        return false;
      }
      // A yes or a no tells its owner something of what was written, so it is only asked about what they can read there, and the same for what they wrote themselves: the card says so.
      const reads = async () => await hearsThere(news.to) && await readsThere(run.user_id, news.to);
      // Also when it had to wait for something else, as for the bot's run before it, or for the sandbox to wake.
      if (unjudged && !waits(0)) return failed('no Claude to judge it');
      if (!await reads()) return failed('not heard or read there');
      if (!unjudged) return true; // it was a yes already
      let refused = null; // a no holds for that whole start: what it sends was packed before
      const ready = async () => {
        if (refused) throw refused;
        if (!waits(0)) { refused = new RuleOver('no Claude to judge it'); throw refused; }
        const reader = await reads();
        // While the chat app was asked, that account can have been unlinked or the app changed. Nothing is waited for after this.
        const look = reader && await sourceLook(db, { runId: run.id, claimId: claim.id, to: news.to, reader });
        if (look?.stopping) await marked();
        going.signal.throwIfAborted();
        if (!look || !look.heard || !look.reads) { refused = new RuleOver('not heard or read there'); throw refused; }
      };
      let said;
      try { said = await isAbout(run, news, { provisioner, claim: going, ready, log }); } catch (err) {
        if (err instanceof ClaimLost) throw err;
        const running = err instanceof UnresolvedRunError && err.started;
        await claim.check();
        if (running) { await release(run.id, claim.id, 0); return false; } // lostRun makes sure that it is over, and ends it
        if (stop.aborted) { await stopped(); return false; }
        if (err instanceof RuleOver) return failed(err.message);
        if (err instanceof MachineLimitError && waits(roomDelay(err, run.waits))) {
          const [{ status }] = await rows('SELECT wait_for_room($1, $2, $3, $4) AS status', [run.id, claim.id, run.trigger_id, roomDelay(err, run.waits)]);
          if (!status) throw new ClaimLost();
          return false;
        }
        if (err instanceof UnresolvedRunError && run.attempts < MAX_TRIES && waits(retryMs)) { await finishUnstarted(run, claim, retryMs, false); return false; }
        log('rule not judged', { run: run.id, ...dbError(err) });
        return failed('not judged');
      }
      const now = new Date();
      const quota = quotaReset(said.limitHit, now);
      await rows('SELECT save_claude_outcome(user_id, started_at, $3, $4, $5, $6, $7) FROM runs WHERE id = $1 AND claim_id = $2', [run.id, claim.id, now, !!said.loginExpired, quota?.until ?? null, quota?.known ?? false, said.fits !== null]);
      if (said.fits === null) return failed('not judged');
      // Asked once more, for a no as well: who left the channel meanwhile learns neither.
      if (!await reads()) return failed('not heard or read there');
      if (!said.fits) { await end(run, claim, { status: 'cancelled', reason: 'not what the rule is about' }); return false; }
      // From here on it is a run like any other rule's.
      // What is passed on stays where it is, only marked: rule_pass takes it from there.
      const { rowCount } = await db.query(run.event.spec.do === 'pass'
        ? "UPDATE runs SET event = jsonb_set(event, '{news,fits}', 'true') WHERE id = $1 AND claim_id = $2 AND status = 'running' AND event->'news' ? 'passing'"
        : "UPDATE runs SET event = jsonb_set(event, '{news}', event->'news'->'unjudged') WHERE id = $1 AND claim_id = $2 AND status = 'running' AND event->'news' ? 'unjudged'", [run.id, claim.id]);
      if (!rowCount) throw new ClaimLost();
      return true;
    };
    const byRule = async () => {
      let paused = false; // while it waited to be sent: then nothing went wrong, and the page doesn't say so
      // Where rule_fire puts the message: further in if it is to be judged first or passed on, so that no older worker takes it for an ordinary one.
      const kept = run.event.news ?? {};
      const passes = run.event.spec.do === 'pass';
      unjudged = passes ? !!run.event.spec.about && kept.fits !== true : !!kept.unjudged;
      run.event = { ...run.event, news: (passes ? kept.passing : kept.unjudged ?? kept) ?? {} };
      if (run.event.spec.about && !await judged()) return;
      if (run.event.spec.do === 'reply') {
        // A text its owner allowed, to the letter, under the message that set it off. What was written there goes nowhere.
        const { spec, news } = run.event;
        if (!await hearsThere(news.to)) { await end(run, claim, { status: 'failed', reason: 'no longer heard there' }); return; }
        if (!await internalThere(news.to)) { await end(run, claim, { status: 'failed', reason: 'shared with another company, or not known' }); return; }
        await dispatch(); // from here on it isn't sent again
        const still = async (x) => {
          await claim.last?.(x);
          const gone = () => Object.assign(new Error('not in that channel any more'), { refused: true });
          const reader = spec.about ? await readsThere(run.user_id, news.to) : null;
          if (reader === false) throw gone();
          // The last that the chat app is asked: our own database doesn't know it. What is read after it is all in there.
          if (!await internalThere(news.to)) throw Object.assign(new Error('shared with another company, or not known'), { refused: true });
          await claim.check();
          const off = () => Object.assign(new Error('no longer heard there'), { refused: true });
          if (!await hearsThere(news.to)) throw off();
          const look = await sourceLook(db, { runId: run.id, claimId: claim.id, to: news.to, reader });
          if (!look) throw new ClaimLost();
          if (look.stopping) { await marked(); throw new Stopped(); }
          if (look.off) paused = true;
          if (look.off || !look.heard) throw off();
          if (reader && !look.reads) throw gone();
          // Nothing is waited for after this.
          stop.throwIfAborted();
          claim.signal.throwIfAborted();
        };
        const delivery = await surfaceOf(news.to).then((s) => s.reply(shownAs(news.to), spec.reply, { ...claim, last: still, under: true })).then(() => null, (err) => {
          if (over(err)) throw err;
          log('reply not delivered', { run: run.id, ...dbError(err) });
          return 'reply not delivered';
        });
        await end(run, claim, paused ? { status: 'cancelled', reason: 'the rule was switched off' } : delivery ? { status: 'failed', reason: delivery } : { status: 'succeeded', reason: null, ...(place === PRIVATE && { kept: { place, text: forTalk(ruleKept({ spec })), era } }) });
        return;
      }
      // What somebody wrote goes to the owner alone, and the bot's own conversation only gets that it happened. A link is good to have, no more.
      if (place !== PRIVATE) { await end(run, claim, { status: 'failed', reason: 'no direct message' }); return; }
      const { spec, news, last } = run.event;
      // Switched off or changed since it was heard: nothing of it is told, not even that somebody wrote.
      if (!await hearsThere(news.to)) { await end(run, claim, { status: 'failed', reason: 'no longer heard there' }); return; }
      if (spec.do === 'remind') {
        // An ordinary reminder of theirs, set by the database in the same step that ends this: once, or not at all. It is sent when it is due, like any other,
        // and only then is asked whether they can read where it was written.
        if (spec.about && !await readsThere(run.user_id, news.to)) { await end(run, claim, { status: 'failed', reason: 'not heard or read there' }); return; } // last of all: that it fits tells them what it is about
        const [{ status }] = await rows('SELECT status FROM rule_remind($1, $2, $3)', [run.id, claim.id, ruleReminder({ spec, news })]);
        if (status === 'stop') { await marked(); throw new Stopped(); }
        if (status === 'over') throw new ClaimLost();
        if (status !== 'set') { await end(run, claim, { status: 'failed', reason: status === 'full' ? 'too many reminders by rules' : 'no reminder set' }); return; }
        await each('afterRun', run, { status: 'succeeded', reason: null });
        return;
      }
      if (spec.do === 'pass') {
        if (!closes) { await end(run, claim, { status: 'failed', reason: 'no closed runs here' }); return; }
        // Queued for the other bot by the database in the same step that ends this: once, or not at all. That one answers the owner.
        const [{ from }] = await rows("SELECT coalesce(nullif(display_name, ''), name) AS from FROM bots WHERE id = $1", [run.bot_id]);
        // The chat app is asked first, as that can take a while. The app the message came in by, its channels and that account are asked once more in the step that passes it on.
        const reader = await readsThere(run.user_id, news.to);
        if (!reader) { await end(run, claim, { status: 'failed', reason: 'not heard or read there' }); return; }
        const [{ status }] = await rows('SELECT rule_pass($1, $2, $3, $4) AS status', [run.id, claim.id, passText({ spec, news }, from), reader]);
        if (status === 'stop') { await marked(); throw new Stopped(); }
        if (status === 'over') throw new ClaimLost();
        if (status !== 'done') { await end(run, claim, { status: 'failed', reason: PASS_FAILED[status] ?? 'not passed on' }); return; }
        await each('afterRun', run, { status: 'succeeded', reason: null });
        return;
      }
      // Being the bot's owner lets nobody read a channel they aren't in. What they wrote there themselves they know.
      const known = news.own === true && !spec.about; // what it is about is asked of Claude only for what they can read, also of their own
      const shown = known || await readsThere(run.user_id, news.to);
      if (spec.about && !shown) { await end(run, claim, { status: 'failed', reason: 'not heard or read there' }); return; } // that it fits would tell them what it is about
      const link = shown ? await linkOf(news.to) : null;
      await dispatch(); // from here on it isn't sent again
      // Asked again right before every request, a second try as well: sending can have to wait.
      const still = async (x) => {
        const gone = () => Object.assign(new Error('not in that channel any more'), { refused: true });
        const reader = shown && !known ? await readsThere(run.user_id, news.to) : null;
        if (reader === false) throw gone();
        await claim.last?.(x);
        await claim.check();
        // Last of all, as channels can be switched off at any moment, and a claim that was just checked is held for a while. Nothing is waited for after it.
        const off = () => Object.assign(new Error('no longer heard there'), { refused: true });
        if (!await hearsThere(news.to)) throw off();
        const look = await sourceLook(db, { runId: run.id, claimId: claim.id, to: news.to, reader });
        if (!look) throw new ClaimLost();
        if (look.stopping) { await marked(); throw new Stopped(); }
        if (look.off) paused = true;
        if (look.off || !look.heard) throw off();
        if (reader && !look.reads) throw gone();
        stop.throwIfAborted();
        claim.signal.throwIfAborted();
      };
      const delivery = await tell(ruleMessage({ spec, news, last }, { shown, link }), { ...claim, last: still });
      await end(run, claim, paused ? { status: 'cancelled', reason: 'the rule was switched off' } : delivery ? { status: 'failed', reason: delivery } : { status: 'succeeded', reason: null, kept: { place, text: forTalk(ruleKept({ spec })), era } });
    };
    if (rule) { await orStopped(byRule); return; }
    // Where others can read the answer the bot works without its notes, files, logs and profile. A sandbox image that can't keep them from it
    // (after a rollback) isn't started for that at all: the logs hold what was said in direct messages.
    // The same for what came in at a bot's link: only its owner reads the answer, but anyone may have sent it, and that must not get at the notes, or into them.
    // What came up in a tool of its owner's goes nowhere but to their direct messages, and the bot itself isn't started for it (event-answers.js).
    const isNew = run.trigger_kind === 'event';
    if (isNew && place !== PRIVATE) { await onlySay(SAY.no_events); return; }
    // Nor for a message that a rule of another bot passed on to it (rule_pass): somebody else may have written that too.
    const cameIn = isNew || run.trigger_kind === 'hook';
    // What is kept of the conversation, whether or not it works out: where (null: nothing is), and what was asked.
    const keptAt = (undelivered) => (practice || undelivered || (cameIn && place !== PRIVATE) ? null : saidAt());
    const asking = { thread: asked ? threadOf(to) : null, said: asked && run.event?.kind === 'message' ? forTalk(saidWith(run.event)) : null };
    const passed = run.trigger_kind === 'hook' && run.event?.passed === true ? run.event.news ?? {} : null;
    // It can have waited for a day. Its owner is told something of it only while they can read it where it was written, and while that is still heard.
    // The chat app is asked first, as that can take a while. All that is archie's own to know comes last, in one look, and nothing is waited for after that.
    const passStands = async ({ start = false } = {}) => {
      const reader = await readsThere(run.user_id, passed.to);
      if (!reader || !await hearsThere(passed.to)) return false;
      await claim.check();
      const look = await sourceLook(db, { runId: run.id, claimId: claim.id, to: passed.to, reader });
      if (!look) throw new ClaimLost();
      if (look.stopping) { await marked(); throw new Stopped(); }
      stop.throwIfAborted();
      if (start && !look.handing) throw new SwitchedOff();
      claim.signal.throwIfAborted();
      return look.heard && look.reads;
    };
    if (passed) {
      const stands = place === PRIVATE && await orStopped(passStands);
      if (stands === null) return; // stopped meanwhile
      if (!stands) { await end(run, claim, { status: 'failed', reason: 'not heard or read there' }); return; }
    }
    const inChannel = practice || place !== PRIVATE || cameIn;
    // Nor at a tool that doesn't ask: only at the relay does each call wait for the owner. And what it says of it isn't told to the bot again later, when its notes are open (saidAt).
    if (inChannel && !isNew && (provisioner.closesNotes !== true || (practice && !practises) || (cameIn && !grants) || (passed && !closes))) { await onlySay(practice ? SAY.no_practice : passed ? SAY.no_passed : cameIn ? SAY.no_links : SAY.no_channels); return; }
    // Where the surface can show it is at work, that and no message; where it can't, or that failed, "On it…".
    // They know already if it had to wait for room.
    if (asked && surface.working) working.stop = await aside(() => surface.working(to, claim));
    if (asked && !run.waits && !working.stop) shown = await aside(() => surface.reply(to, WORKING, claim));
    if (run.trigger_id) await dispatch();
    // Asked before each request of a start, and Archil's library sends one again after a no. What it sends was packed before, so a no holds for that whole start.
    let refused = null;
    let fromChat = false; // is it given something read in their direct messages, or does its session have that? They may have it forget that meanwhile.
    let forgotten = false; // the session and what goes along may not be used any more: the next start is without them
    let asOf = era; // what it is given was read after this
    /** Right before a start, with what it is given packed: may it still have that? They can have it forget, or turn Gmail off, while its machine starts. */
    const stillItsChat = async () => {
      if (!chat) {
        if ((fromChat || session || lately) && await talk.era(run.bot_id) !== asOf) { forgotten = true; throw refuse(); }
        return;
      }
      for (let n = 0; n < 5; n++) {
        // Marked before Claude can read any mail, so that it holds however this run ends. This may have to wait for somebody who holds the row, so nothing is decided by it.
        await rows(`WITH now AS (SELECT ${READS_MAIL} AS mail)
          UPDATE threads SET mail = true FROM now WHERE ${THREAD} AND threads.bot_id = $6 AND NOT threads.mail AND (now.mail OR EXISTS (SELECT 1 FROM runs WHERE id = $7 AND had_mail))`, [...key, run.bot_id, run.id]);
        // Everything that counts as of one moment, after that: this waits for nobody. The start is sent next.
        const [now] = await rows(`SELECT (SELECT forgot_at FROM bots WHERE id = $6) IS NOT DISTINCT FROM $8::timestamptz AS stands, m.reads,
            (SELECT mail FROM threads WHERE ${THREAD} AND bot_id = $6) AS mail,
            EXISTS (SELECT 1 FROM runs WHERE id = $7 AND had_mail) AS had,
            EXISTS (SELECT 1 FROM runs WHERE id = $7 AND claim_id = $9 AND status = 'running' AND lease_until > now()) AS ours,
            EXISTS (SELECT 1 FROM runs WHERE id = $7 AND claim_id = $9 AND stop_asked_at IS NOT NULL) AS stopping
          FROM (SELECT ${READS_MAIL} AS reads) m`, [...key, run.bot_id, run.id, asOf, claim.id]);
        if (now.stopping) { await marked(); throw new Stopped(); }
        stop.throwIfAborted();
        if (!now.ours) throw new ClaimLost();
        if (!now.stands) { forgotten = true; throw refuse(); }
        if (now.mail === false && (now.reads || now.had)) continue; // it got at mail only just now: marked first
        if (!now.mail || now.reads || !session) return;
        await rows(`UPDATE threads SET session_id = NULL, mail = false WHERE ${THREAD} AND bot_id = $6`, [...key, run.bot_id]);
        forgotten = true;
        throw refuse();
      }
      throw new UnresolvedRunError('the chat could not be marked for mail'); // tried again later, as any start that has to wait
    };
    const refuse = (why = new ContextOver()) => { refused = why; return refused; };
    const ready = async () => {
      if (refused) throw refused;
      await noteMail(rows, run.id); // it has its folders now, also if one is taken away from here on
      for (const step of steps) if (step.ready && !await step.ready(run).catch(() => false)) throw new NotReady(step);
      if (run.handed_path && await unasked(run.user_id)) throw new Unasked(); // after the sandbox was set up: a tool connected later isn't in it
      if (!await upToDate(run.bot_id)) throw new Resaved(); // before the checks below: nothing may come between those and the start
      // Waking the machine takes a while. A bot's own app that was unlinked or changed meanwhile: Claude isn't started for it at all.
      if (asked || wokenThere) await surface.fence?.();
      if (files.some((f) => f.bytes) && await dropGone({ surface, to, files: attached, got: files, claim, over: (err) => err instanceof ClaimLost })) throw refuse();
      // One that may not read there any more: Claude gets nothing of what it read.
      if (readThere && still) await still().catch((err) => { throw err instanceof ClaimLost ? err : refuse(); });
      if (isNew && !await eventAnswers.stands(run)) throw refuse(new NewsOver());
      // Last of all: whatever is asked above can take a while, and its owner can switch it off meanwhile. (Such a run has nothing it read there.)
      if (run.handed_path && !passed && (await rows('SELECT 1 FROM runs WHERE id = $1 AND handed_stopped', [run.id])).length) throw new SwitchedOff();
      await marked(); // not only what the last look found
      stop.throwIfAborted();
      if (passed && !await passStands({ start: true })) throw refuse(new NewsOver());
      started = true;
      // Asked after everything else, the provisioner's own questions too.
      return stillItsChat;
    };
    // The message that started the run can be reacted to, where the surface can.
    const reactable = !!(asked && to.react && surface.react && run.event?.kind === 'message' && typeof run.event.text === 'string');
    // With a custom emoji of that place too. Nobody waits long for that list: without it there are the standard ones.
    const emojis = reactable && surface.emojis ? await aside(() => Promise.race([surface.emojis(to, claim), new Promise((r) => { setTimeout(r, EMOJI_WAIT_MS).unref(); })])
      .catch((err) => { log('custom emoji not listed', { run: run.id, ...dbError(err) }); throw err; })) : null;
    const custom = customEmoji(emojis?.list ?? []);
    // Where the bot was mentioned in a channel or thread, what was said there before (surfaces with recent(): Slack). Read
    // now, for this run only, and never stored; if it can't be read (no scope yet), the bot answers without it.
    // Not even read for a sandbox image that can't take it.
    const written = asked && run.event?.kind === 'message' && typeof run.event.text === 'string';
    const sent = written && Array.isArray(run.event.files) ? run.event.files : [];
    // What people attached, by number: first what came with this very message, then recent() adds what came with those before it.
    const opens = written && !!surface.file && provisioner.takesFiles === true;
    const attached = opens ? sent.slice(0, FILE_LIMITS.count).map((f) => ({ ...f, own: true })) : [];
    // since: a Date is less exact than the time it had to forget, so what came within that millisecond counts as from before it.
    const context = written && surface.recent && provisioner.takesContext ? await aside(() => surface.recent(to, { ...claim, since: era === null ? null : Date.parse(era) + 1, ...(opens && { files: attached }) })) : null;
    // Its session holds that from now on, so whatever it says later is marked as with a tool (talk.js).
    if (context && surface.recentIsOutside) await rows('UPDATE bots SET had_tools = true WHERE id = $1 AND user_id = $2 AND NOT had_tools', [run.bot_id, run.user_id]);
    // Not one of the others' if their messages couldn't be read after all.
    let files = attached.length ? await fetchFiles({ surface, to, files: context ? attached : attached.filter((f) => f.own), claim, over: (err) => err instanceof ClaimLost, log: (err) => log('file not fetched', { run: run.id, ...dbError(err) }) }) : [];
    const wrote = written ? `${wordsOf(run.event)}${opens ? tooMany(sent) : cantOpen(sent)}` : null;
    // Its owner wrote to it: then it may say that they ask for a schedule, a task or a watch. Nobody else's message gets here, nor does a wake of its own.
    // Only what they typed can ask: files without any words can't, whatever is in them.
    const mayAsk = !!(asked && !run.trigger_id && run.event?.kind === 'message' && typeof run.event.text === 'string' && run.event.text.trim());
    if (asked && provisioner.takesContext && run.event?.kind === 'message' && typeof run.event.text === 'string') {
      reader = await aside(async () => channelReader({ rows, surface, run, to, claim,
        // Where only the owner reads the answer, it reads the channels of their accounts in other services too. archie's own page has none itself.
        ...(to.private === true && { others: () => linkedSources({ rows, surfaceOf, reaches, run, surface, to }) }),
        log: (err) => log('channels not read', { run: run.id, ...dbError(err) }) }));
    }
    let still = surface.current && (() => surface.current(to)); // may Claude be given the context?
    // Only where nobody else reads the answer.
    // Not for what came in at a link, or something new in a tool: others wrote that, so the run has no tools, and the bot it hands work to would have them.
    if (!inChannel && typeof run.event?.text === 'string') hands = await openHandOffs(run);
    notable = mayAsk && inChannel;
    const notes = `${reactable ? reactionNote({ list: custom, tell: emojis?.tell }, run.event.text) : ''}${mayAsk ? `${wakesNote(!!events)}${memoryNote()}${notable ? channelNote() : ''}` : ''}${hands?.note ?? ''}`; // with every start: only the last reply counts for them
    const bare = { ...run.event, ...(written && { text: wrote }), ...(practice && { kind: 'schedule', text: `${run.event.prompt}${PRACTICE_NOTE}`, prompt: undefined }), ...(passed && { text: passedOn(run.event.text, passed), passed: undefined, news: undefined }), files: undefined };
    // And what was said with the bot there lately: every message starts from that, a new conversation too. In one that goes on, only what its session doesn't have.
    const remembers = asked && provisioner.takesContext && run.event?.kind === 'message' && place;
    const looksBack = chat && remembers;
    const asks = { channels: reader?.note ?? '', back: looksBack ? lookBackNote() : '' }; // what it may ask for instead of answering
    let said = notes || asks.channels || asks.back ? { ...bare, text: `${bare.text}${notes}${asks.channels}${asks.back}` } : bare; // without what was read
    const recall = async (goesOn) => (remembers ? talkContext(place, chat ? await talk.withChannels({ botId: run.bot_id, ...(goesOn && { told: thread?.told ?? 0 }) })
      : await talk.recall({ botId: run.bot_id, place, ...(goesOn && { since: threadOf(to) }) }, RECALL.owner), to.surface) : '');
    const seen = chat ? await talk.lastOfChat(run.bot_id) : null; // before the recall: what comes in between is told twice sooner than never
    let lately = await recall(!!thread?.session_id);
    const withContext = (...parts) => { const all = parts.filter((p) => typeof p === 'string' && p).join('\n\n'); return all ? { ...said, context: all } : said; };
    let readThere = typeof context === 'string' && !!context;
    let found = context;
    fromChat = readThere && place === PRIVATE;
    let event = withContext(lately, context);
    let session = thread?.session_id ?? null;
    // Once it is told of channels, that is in a copy of the chat's session. The chat goes on from before that, so it never holds what was read: `chatSession`.
    let copied = false;
    let chatSession = null;
    let lookedUp = ''; // what looking back found, for a start without the session that was told of it
    let lookedFor = false; // did it last look back in this chat, and nowhere else?
    const before = { tokens: 0, weight: 0, suggestions: [] }; // of the starts that only asked for channels
    let again = {}; // for a start after the first
    // What it is doing, for a surface that shows it: the newest step, one write at a time. Nothing waits for it, and nothing fails with it.
    let step = null;
    let kept; // what the run's row says; not known at first: an earlier try may have left something
    let keeping = null;
    const doing = !surface.steps ? undefined : (now) => {
      step = now;
      keeping ??= (async () => {
        while (step !== kept && !claim.signal.aborted) {
          kept = step;
          await rows("UPDATE runs SET doing = $3 WHERE id = $1 AND claim_id = $2 AND status = 'running'", [run.id, claim.id, kept]);
        }
      })().catch((err) => log('step not kept', { run: run.id, ...dbError(err) })).finally(() => { keeping = null; });
    };
    const launch = () => {
      refused = null;
      doing?.(null);
      if (isNew) return eventAnswers.answer(run, { claim: going, ready });
      return provisioner.runBot(run.user_id, run.bot_id, { event, ...(typeof run.event?.text === 'string' && { last: `${voiceNote()}${run.trigger_kind === 'watch' ? quietNote() : ''}` }), ...(files.length ? { files } : {}), runId: run.id, approvedOnly: true, inChannel, othersRead: practice || place !== PRIVATE, ...((practice || cameIn) && { noTools: true }), ...(passed && { noWeb: true }), waited, onText: show, ...(doing && { onStep: doing }), claim: going.check, ready, signal: going.signal, ...(own ? { grants: own } : {}), ...(session ? { resumeSessionId: session, ...(copied && session === chatSession && { fork: true }) } : {}), ...again });
    };
    // For tools at the relay (grants: it is on): good for this run, this bot and one tool, only while we hold this claim.
    // None for what came in at a link: even looking up which tools there are asks the service, and the everyday ones never ask the owner.
    const own = !cameIn && !practice && grants && {
      mint: async (connectionId) => (await grants.mint({ userId: run.user_id, botId: run.bot_id, runId: run.id, connectionId, claimId: claim.id }))?.token ?? null,
      revoke: () => grants.revokeRun(run.id, claim.id),
    };
    /** Nobody is told here: the next look finds the same, stops and says so. */
    const newsOver = async () => { log('new thing left out', { run: run.id }); await end(run, claim, passed ? { status: 'failed', reason: 'not heard or read there' } : { status: 'cancelled', reason: 'tool not there any more' }); };
    let out;
    try {
      for (let [i, round] = [1, 1]; !out; i++) {
        try {
          stop.throwIfAborted();
          await writeSaved(run, claim);
          out = await launch();
          if (!out.result) stop.throwIfAborted();
          // Claude Code doesn't keep a session for ever. Nothing was started: a new one is, with what was said lately.
          if (out.result?.sessionGone && session) {
            log('session gone', { run: run.id });
            out = null;
            if (session === chatSession) chatSession = null;
            session = null;
            lately = [await recall(false), lookedUp].filter(Boolean).join('\n\n');
            event = { ...event, context: [lately, readThere ? found : ''].filter(Boolean).join('\n\n') || undefined };
            again = { ...again, logId: `${run.id}-${round}-new` };
            i -= 1;
            continue;
          }
          const may = round < ROUNDS && out.result?.status === 'succeeded';
          const wants = reader && may ? reader.take(out.result.reply) : null;
          const back = looksBack && may ? takeLookBack(out.result.reply).asked : [];
          const channels = !!(wants?.list || wants?.read.length);
          if (!channels && !back.length) break;
          // It asked for channels, or for what was said before, instead of answering: look, and start it again in the same session.
          const { result } = out;
          out = null;
          if (channels) {
            // Its session holds what it is told from now on, so whatever it says later is marked as with a tool (talk.js).
            await rows('UPDATE bots SET had_tools = true WHERE id = $1 AND user_id = $2 AND NOT had_tools', [run.bot_id, run.user_id]);
            // Once it is told of another service's channels, that session isn't for a later message either (see keep), also when this worker stops before it says so: let go of before anything is read.
            // The private chat's own session isn't told at all where the runner can go on with a copy.
            if (chat && !reader.looked && result.canFork === true) { copied = true; chatSession = result.sessionId ?? null; }
            if (chat ? !copied : reader.elsewhere && asked) {
              await rows(`UPDATE threads SET session_id = NULL WHERE ${THREAD} AND bot_id = $6
                AND EXISTS (SELECT 1 FROM runs WHERE id = $7 AND claim_id = $8 AND status = 'running' AND lease_until > now())`, [...key, run.bot_id, run.id, claim.id]);
              await claim.check();
            }
            found = await reader.look(wants);
            still = () => reader.still();
            readThere = true;
          }
          const text = `${bare.text}${notes}`;
          round += 1;
          const last = round === ROUNDS;
          // Only what its owner and it said, so its session may have it. That it was forgotten meanwhile is asked right before the start, as of everything in this chat.
          lookedFor = back.length > 0 && !reader?.looked;
          lately = back.length ? await lookBack(talk, run.bot_id, back) : ''; // what was said lately the session has already
          if (back.length) lookedUp = lately;
          const under = back.length ? lookedBack(last) : last ? '' : asks.back;
          said = { ...bare, text: `${text}${channels ? reader.next({ over: true }) : ''}${under}` };
          event = { ...bare, text: `${text}${channels ? reader.next({ last }) : last ? '' : asks.channels}${under}`, context: [lately, channels ? found : ''].filter(Boolean).join('\n\n') };
          session = result.sessionId ?? session;
          before.tokens += tokensOf(result.usage);
          before.weight += weightOf(result.usage);
          before.suggestions.push(...(Array.isArray(result.suggestions) ? result.suggestions : []));
          const had = waited ? await waited(run.id) : 0; // what it waited for the person before isn't time of this start
          again = { logId: `${run.id}-${round}`, maxMs: ROUND_MS, ...(waited ? { waited: async (id) => await waited(id) - had } : {}) };
          i = 0;
          continue;
        } catch (err) {
          if (err instanceof ContextOver) { // once: nothing read there is left after this
            readThere = false;
            fromChat = false;
            files = files.filter((f) => f.own);
            if (reader?.looked || forgotten) {
              // Its session may hold what an earlier look found, or what it had to forget, so this start gets a new one, with what was said lately instead.
              reader?.forget();
              session = null;
              if (forgotten) { lookedUp = ''; chatSession = null; copied = false; asOf = await talk.era(run.bot_id); } // that before the recall
              forgotten = false;
              before.suggestions.length = 0; // they may hold it too
              lately = [await recall(false), lookedUp].filter(Boolean).join('\n\n');
            }
            event = withContext(lately);
            i -= 1;
            continue;
          }
          if (err instanceof Resaved) { i -= 1; continue; }
          if (err instanceof SwitchedOff) { await endOff(); return; }
          if (err instanceof Unasked) { await onlySay(UNASKED); return; }
          if (!(err instanceof NotReady)) throw err;
          await claim.check();
          const held = await err.step.beforeRun?.(run);
          if (typeof held?.reply === 'string') { await onlySay(held.reply); return; }
          if (!held?.notBefore && i < READY_TRIES) continue;
          await finishUnstarted(run, claim, retryMs, false);
          return;
        }
      }
    } catch (err) {
      // Whatever it broke off with. Not when it may still be running: then lostRun is sure of that first, and says so.
      if (stop.aborted && !(err instanceof ClaimLost) && !(err instanceof UnresolvedRunError && err.started)) { await claim.check(); await stopped(); return; }
      if (err instanceof MachineLimitError) {
        await claim.check();
        // Not a try: it waits for as long as it takes. Put back before the person is told, which can take a while.
        const [{ status }] = await rows('SELECT wait_for_room($1, $2, $3, $4) AS status', [run.id, claim.id, run.trigger_id, roomDelay(err, run.waits)]);
        if (!status) throw new ClaimLost();
        if (status === 'cancelled') await each('afterRun', run, { status, reason: 'wake cancelled' });
        else if (shown) await sayTo(run, (o) => surface.edit(shown, SAY.no_room, o)).catch((e) => log('could not tell', { run: run.id, ...dbError(e) }));
        else if (working.stop && !run.waits) {
          await stopWorking(); // the run is put back already, so not with the claim: as the edit above
          await sayTo(run, (o) => surface.reply(to, SAY.no_room, o)).catch((e) => log('could not tell', { run: run.id, ...dbError(e) }));
        }
        return;
      }
      if (err instanceof NewsOver) { await newsOver(); return; }
      log('run failed', { run: run.id, ...dbError(err) });
      await claim.check();
      // It ran and may still be running. The row stays with the bot until that is settled; see lostRun.
      if (err instanceof UnresolvedRunError && err.started) { await release(run.id, claim.id, 0); return; }
      if (err instanceof UnresolvedRunError) {
        const retry = run.attempts < MAX_TRIES;
        if (shown && retry) await aside(() => surface.edit(shown, 'Waiting for something from before to finish on your machine…', claim));
        const status = await finishUnstarted(run, claim, retry ? retryMs : null, false);
        if (!retry && !status) {
          await tell(SAY.stuck);
          // A pause can arrive while the failure notice is in flight.
          if (!await finishUnstarted(run, claim, null, true)) throw new ClaimLost();
        }
        return;
      }
      const why = err instanceof ImageNotApprovedError ? 'old_machine' : err.code === 'key_pending' ? 'key_pending' : 'failed';
      const link = ['old_machine', 'key_pending'].includes(why);
      if (link) await claim.check();
      const sent = link && await sendLink(run, SAY[why], claim).catch((e) => { if (e instanceof ClaimLost) throw e; log('link not sent', dbError(e)); return false; });
      const text = !link ? SAY[why] : `I can't work right now. ${sent ? "I've sent you a direct message about it." : 'Open archie\'s page to see what your machine needs.'}`; // said only when it was sent
      const undelivered = await tell(await withSent(run, text));
      const at = keptAt(undelivered);
      await end(run, claim, { status: 'failed', reason: why, kept: { place: at, text: forTalk(text), era, ...asking, over: chat && link ? null : key } }); // nothing was started then, and the private chat is told of it all the same (in_chat)
      return;
    }
    let result = out.result && before.suggestions.length ? { ...out.result, suggestions: [...before.suggestions, ...(Array.isArray(out.result.suggestions) ? out.result.suggestions : [])] } : out.result;
    await claim.check();
    const signedOut = !!result?.loginExpired;
    const now = new Date();
    const quota = result?.status === 'failed' ? quotaReset(result.limitHit, now) : null;
    const limited = result?.status !== 'succeeded' && !!result?.limitHit;
    const short = signedOut ? 'Your Claude login expired.' : limited ? 'Your Claude plan reached its usage limit.' : null;
    const ok = result?.status === 'succeeded';
    // [react: name] lines at the start of the reply: reacted to if the run worked, and never part of what is posted.
    const replied = looksBack ? takeLookBack(result?.reply).text : result?.reply;
    const wakes = takeWakes(reader && replied ? reader.take(replied).text : replied);
    const memory = takeMemory(wakes.text);
    const toKeep = notable ? takeNote(memory.text) : { asked: false, text: memory.text };
    const jobs = hands ? takeHandOffs(toKeep.text) : { jobs: [], text: toKeep.text };
    const taken = short ? { names: [], text: '' } : takeReactions(jobs.text, custom);
    const ownEmoji = (name) => custom.find((e) => e.name === name);
    // Made from other channels: before each request, a second try and an edit too, whoever asked must still be able to read them. The claim is asked last.
    const guarded = reader?.looked ? { ...claim, last: async () => {
      await reader.still().catch((err) => { throw err instanceof ClaimLost ? err : new ChannelsOver(); });
    } } : isNew || passed ? { ...claim, last: async () => {
      if (passed) { if (!await passStands()) throw new NewsOver(); return; } // it asks for the claim itself, last of all
      if (!await eventAnswers.stands(run)) throw new NewsOver();
      await claim.check();
    } } : claim;
    if (reactable && result?.status === 'succeeded') {
      for (const name of taken.names) await aside(() => surface.react(to.react, ownEmoji(name) ?? name, guarded).catch((err) => { log('reaction not added', { run: run.id, ...dbError(err) }); throw err; }));
    }
    // What was set or cancelled is archie's to say, under the bot's words.
    const changed = mayAsk && wakes.asked && result?.status === 'succeeded' ? await askedWakes.handle(run, claim, async () => surface.fence?.(), { learn: wakes.learn, stays: staysThere }) : '';
    // What is remembered and what was forgotten too. That is only ever in this answer: neither is kept as something that was said.
    const recalled = mayAsk && memory.asked && result?.status === 'succeeded' ? await askedMemory.handle(run, claim, async () => surface.fence?.(), { stop }) : null;
    // What its owner told it in a channel goes into its notes, in their words.
    const noted = toKeep.asked && ok ? await channelNotes.keep(run, claim, to, async () => surface.fence?.()) : '';
    // Like the answer, asked before each one: not if it was made from channels that may not be read any more.
    let handed = '';
    if (jobs.jobs.length && ok) {
      const mayStill = async () => { await marked(); return !stop.aborted && (!reader?.looked || await guarded.last().then(() => true, (err) => { if (err instanceof ChannelsOver) return false; throw err; })); };
      handed = await hands.give(claim, jobs.jobs, mayStill);
    }
    // A watch that found nothing its owner waits for: nothing is sent but what it did without asking, now or with the digest, and it isn't kept as something that was said. Unless it handed something over: they are told of that too.
    const empty = ['watch', 'event'].includes(run.trigger_kind) && ok && saysNothing(taken.text);
    const quiet = empty && !handed;
    const spoken = [empty ? '' : taken.text, handed, changed, noted].filter(Boolean).join('\n\n') || (mayAsk && wakes.learn && ok ? SAY.heard : '');
    const words = [spoken, recalled?.says].filter(Boolean).join('\n\n') || (reactable && result?.status === 'succeeded' && taken.names.length ? taken.names.map((name) => ownEmoji(name)?.shown ?? emojiOf(name)).join(' ') : '');
    // For the morning digest: kept here instead of sent, and sent by steps/digest.js. What came from other channels goes by itself: whether they may still be read is asked as it is sent.
    const nothing = ok && result.reply && lookedFor ? SAY.no_look_back : reader && ok && result.reply ? SAY.no_answer : SAY.failed;
    const source = passed && ok && words ? await linkOf(passed.to) : null;
    const told = await withSent(run, quiet ? '' : short ? (asked ? short : '') : `${words || nothing}${source ? `\n\n${source}` : ''}`);
    const later = told && !short && !passed /* asked about right before it goes out */ && !reader?.looked && !begun && await keepForDigest(rows, run, claim, told);
    let undelivered;
    let gone = false;
    try { undelivered = later || !told ? null : await tell(told, words && !short ? guarded : undefined); } catch (err) {
      if (passed && err instanceof Stopped) { await claim.check(); await stopped(); return; }
      if (err instanceof NewsOver) { await newsOver(); return; }
      if (!(err instanceof ChannelsOver)) throw err;
      gone = true;
      log('answer from other channels left out', { run: run.id });
      result = { ...result, suggestions: [] };
      await tell(await withSent(run, [SAY.channels_over, changed, noted, recalled?.says].filter(Boolean).join('\n\n'))); // what was set or cancelled comes from the owner's message alone
      undelivered = 'channels not readable any more';
    }
    if ((practice || recalled?.forgot || reader?.apart) && result) result = { ...result, suggestions: [] };
    // Suggestions and the session are kept only if they may still read it now, whatever was said: archie's own words are sent without asking.
    if (reader?.looked && result && !gone) {
      try { await guarded.last(); } catch (err) {
        if (!(err instanceof ChannelsOver)) throw err;
        gone = true;
        log('suggestions from other channels left out', { run: run.id });
        result = { ...result, suggestions: [] };
      }
    }
    // A session that led to an unexplained error may be what's broken. The next message starts a new one. So it does after
    // an answer that was left out: that session holds what may not be read any more. And so it does once it was told of channels in another service: that account may be
    // unlinked, or reading switched off, before the next message, which would go on with everything that was read.
    // The private chat isn't told of channels at all: it goes on from before that, whatever came of it. What was asked and that it was answered goes along with the next message.
    const apart = chat && reader?.looked;
    const keep = recalled?.forgot ? null : apart ? chatSession
      : result && !gone && !reader?.apart && result.reason !== 'error' ? result.sessionId ?? null : null;
    const given = chat && remembers && keep ? seen : null; // its first start was given that, also when it then looked in channels
    const tokens = before.tokens + tokensOf(result?.usage);
    // What the next message is told was said: also when it didn't work out, with what they were told then. Not what came from elsewhere, only that it did.
    const wasSaid = () => {
      if (quiet) return '';
      if (!ok) return short ? (asked ? short : '') : SAY.broke_off[result?.reason] ?? SAY.failed; // never its own words: they can hold what a tool gave it
      if (reader?.looked) return SAY.from_channels;
      if (cameIn) return SAY.from_outside;
      return recalled ? spoken : words || (lookedFor ? SAY.no_look_back : SAY.no_answer);
    };
    // All of it or nothing: once the run is someone else's, its thread and its owner's sign-in may have moved on.
    // Deletion locks the owner before cancelling runs. Save in the same order.
    const saved = await rows(`WITH owner AS (
        SELECT id FROM users WHERE id = $5 AND deleting_at IS NULL FOR NO KEY UPDATE
      ), mine AS (
        UPDATE runs SET status = $7, error = $8, finished_at = now(), lease_until = NULL
        WHERE id = $9 AND claim_id = $10 AND status = 'running' AND lease_until > now()
          AND EXISTS (SELECT 1 FROM owner) RETURNING id, user_id, bot_id, started_at, had_mail),
      since AS (${botSince('(SELECT bot_id FROM mine)', '$21')}),
      t AS (UPDATE threads SET session_id = ${sessionSince('$6')}, mail = threads.mail OR mine.had_mail, told = coalesce($23::bigint, threads.told), updated_at = now() FROM mine WHERE ${THREAD} AND threads.bot_id = mine.bot_id),
      k AS (INSERT INTO talk (user_id, bot_id, place, thread, said, answer, tools, in_chat) SELECT user_id, bot_id, $17, $18, $19, $20, since.tooled, $24::boolean
          FROM mine JOIN since ON since.id = mine.bot_id WHERE $17::text IS NOT NULL AND $20::text <> ''),
      n AS (INSERT INTO usage_events (user_id, bot_id, run_id, kind, quantity, weight) SELECT user_id, bot_id, id, 'model_tokens', $12::bigint, $22::bigint FROM mine WHERE $12::bigint > 0)
      SELECT save_claude_outcome(user_id, started_at, $13, $11, $14, $15, $16) FROM mine`,
    [...key, keep, ok ? 'succeeded' : 'failed', ok ? undelivered : result?.reason ?? 'no result', run.id, claim.id,
      signedOut, tokens, now, quota?.until ?? null, quota?.known ?? false, ok,
      recalled?.forgot ? null : keptAt(undelivered), asking.thread, asking.said, forTalk(wasSaid()), era, before.weight + weightOf(result?.usage), given, !!(given !== null && ok && !apart)]);
    if (!saved.length) throw new ClaimLost();
    await each('afterRun', run, result ?? { status: 'failed', reason: 'no result' });
  }

  /**
   * Close a run that has no result: stopped, if that was asked by now, or else interrupted. → which, or undefined once it is someone else's.
   * What they had asked is kept with what they are told of it, `text` if it was stopped, unless the bot was to forget everything since. The conversation's session stays, with what the bot
   * had done of it as far as Claude Code wrote it down: this tells the bot that it isn't to go on with that.
   */
  const closeCut = async (run, claim, place, text) => (await rows(`WITH mine AS (
      UPDATE runs SET status = CASE WHEN stop_asked_at IS NULL THEN 'failed' ELSE 'cancelled' END, error = CASE WHEN stop_asked_at IS NULL THEN 'interrupted' ELSE 'stopped' END,
        finished_at = now(), lease_until = NULL
      WHERE id = $1 AND claim_id = $2 AND status = 'running' AND lease_until > now() RETURNING user_id, bot_id, started_at, error),
    since AS (${botSince('(SELECT bot_id FROM mine)', '(SELECT CASE WHEN forgot_at < (SELECT started_at FROM mine) THEN forgot_at END FROM bots WHERE id = (SELECT bot_id FROM mine))')}),
    k AS (INSERT INTO talk (user_id, bot_id, place, said, answer, tools) SELECT user_id, bot_id, $3, $4, CASE mine.error WHEN 'stopped' THEN $5 ELSE $6 END, since.tooled
        FROM mine JOIN since ON since.id = mine.bot_id WHERE $3::text IS NOT NULL AND $4::text IS NOT NULL)
    SELECT error FROM mine`, [run.id, claim.id, place, run.reply_to && run.event?.kind === 'message' ? forTalk(saidWith(run.event)) : null, text, SAY.interrupted]))[0]?.error;

  /** Give a run up to lostRun, in ms from now. */
  const release = (id, claimId, ms) => rows("UPDATE runs SET claim_id = NULL, lease_until = now() + $3 * interval '1 millisecond' WHERE id = $1 AND claim_id = $2 AND status = 'running'", [id, claimId, ms]);

  /** A run whose claim ran out. It stays "running", so nothing else of that bot starts. */
  async function takeLostRun() {
    return (await rows(`UPDATE runs SET claim_id = $1, lease_until = ${LEASE} WHERE id = (SELECT id FROM runs WHERE status = 'running' AND lease_until < now()
      ORDER BY lease_until LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING ${RUN}`, [randomUUID()]))[0] ?? null;
  }
  async function lostRun(run, claim) {
    if (run.wake_unstarted) {
      await finishUnstarted(run, claim, null, true);
      return;
    }
    try { await provisioner.settle(run.user_id, { runId: run.id }); } catch (err) {
      log('interrupted run not settled yet', { run: run.id, ...dbError(err) });
      await release(run.id, claim.id, retryMs);
      return;
    }
    run.to = await whereTo(run);
    const reason = await closeCut(run, claim, run.to ? placeOf(run.to) : null, SAY.stopped);
    if (!reason) return;
    const surface = await surfaceOf(run.to ?? {});
    const clear = surface && (!run.reply_to || await clearWhere(surface, run.to).catch((err) => { log('channel not checked', dbError(err)); return false; }));
    if (clear) await withSent(run, SAY[reason]).then((said) => sayTo(run, (o) => post(run.to, said, o))).catch((err) => log('could not tell', { run: run.id, ...dbError(err) }));
    await each('afterRun', run, { status: reason === 'stopped' ? 'cancelled' : 'failed', reason });
  }

  /** Other work nobody is doing any more: a sign-in whose process died, or a bot that answered but didn't stop. */
  const settling = new Set();
  const cleaning = cleanTools ? createCleanTools({ rows, provisioner, log, retryMs, going: () => running }) : null;
  let pass = null;
  let sweepAt = 0;
  async function sweep() {
    if (Date.now() < sweepAt) return;
    sweepAt = Date.now() + retryMs;
    // Grants of what is over already fail every check; this only marks them.
    if (grants) await grants.endDead().catch(() => {});
    if (grants) await rows("DELETE FROM relay_grants WHERE (expires_at < now() - interval '1 day' OR revoked_at < now() - interval '1 day')").catch(() => {}); // history goes after a day (grants.sweep does the same)
    if (cleaning?.due() && !pass && busy.size < slots) {
      const p = cleaning.pass().catch((err) => log('old tool access: not finished yet', dbError(err))).finally(() => { pass = null; busy.delete(p); });
      pass = p;
      busy.add(p);
    }
    for (const userId of await provisioner.abandoned()) {
      if (settling.has(userId) || busy.size >= slots) continue;
      settling.add(userId);
      const p = provisioner.settle(userId).catch((err) => log('earlier work not settled yet', dbError(err))).finally(() => { settling.delete(userId); busy.delete(p); });
      busy.add(p);
    }
  }

  const takeDeletion = async () => (await rows('SELECT id, user_id, kind, args, tell, attempts, waits, claim_id FROM account_deletion_take($1)', [Math.ceil(leaseMs)])
    .catch((err) => { if (err.code === '23505') return []; throw err; }))[0] ?? null;
  async function takeChore() {
    const taken = await rows(
      `UPDATE chores SET status = 'running', claim_id = $1, lease_until = ${LEASE}, attempts = attempts + 1
       WHERE id = (SELECT c.id FROM chores c WHERE c.status = 'queued' AND c.kind <> 'delete_user'
         AND (c.not_before IS NULL OR c.not_before <= now())
         AND NOT EXISTS (SELECT 1 FROM chores o WHERE o.user_id = c.user_id AND (o.status = 'running' OR (o.status = 'queued' AND (o.created_at, o.id) < (c.created_at, c.id))))
         ORDER BY c.created_at, c.id LIMIT 1 FOR UPDATE OF c SKIP LOCKED)
       RETURNING id, user_id, kind, args, tell, attempts, waits, claim_id`, [randomUUID()]).catch((err) => { if (err.code === '23505') return []; throw err; });
    return taken[0] ?? null;
  }

  /** Decided and saved already, and it only takes away: it is finished also for somebody who was taken off the list since, or whose chat account was unlinked. */
  const goesOn = (c) => c.kind === 'delete_user' || (c.kind === 'edit_bot' && !!c.args.tools) || (c.kind === 'delete_bot' && c.args.decided === true); // decided: on archie's page, which hid the bot already
  const askerInvited = async (c, tx) => await reaches(c.user_id, c.tell, tx) && await isInvited(tx ?? db, c.user_id, allowed);
  const tellAsker = (c, text) => sayWhile(() => askerInvited(c), (o) => surfaces[c.tell.surface].dm(c.tell, text, o)).catch((err) => log('could not tell', { chore: c.id, ...dbError(err) }));
  async function doChore(c, claim) {
    // The person confirmed deletion while signed in. Finish that privacy
    // request even if someone takes their invite away in the meantime.
    if (c.kind === 'delete_user') return deleteAccount(c, claim);
    if (!(await rows('SELECT 1 FROM users WHERE id = $1 AND deleting_at IS NULL', [c.user_id])).length) {
      await rows("UPDATE chores SET status = 'failed', lease_until = NULL WHERE id = $1 AND claim_id = $2 AND status = 'running'", [c.id, claim.id]);
      return;
    }
    const { name } = c.args;
    // As for runs: whoever asked may have been taken off the list since, or the list may be new.
    if (!goesOn(c) && !await askerInvited(c)) {
      log('chore dropped: not invited', { chore: c.id });
      await rows("UPDATE chores SET status = 'failed', lease_until = NULL WHERE id = $1 AND claim_id = $2 AND status = 'running'", [c.id, claim.id]);
      return;
    }
    let text;
    let status = 'done';
    try {
      if (c.kind === 'new_bot') {
        await onboarding.createBot(c.user_id, c.args, { claim: claim.check, home: c.tell.surface === 'web' ? undefined : { surface: c.tell.surface, workspaceId: c.tell.workspaceId, externalUserId: c.tell.externalUserId } }); // asked on the page: as for one made there
        text = `${name} is ready. Write "${name}" and then what you need.`;
      } else if (c.kind === 'edit_bot') {
        // saved: the id of a bot whose text is saved already (asked_changes_press), so only its file is left to write.
        // tools: the form with a bot's tools turned one off. That is saved and said; what is left is to take it out of the sandbox.
        if (c.args.tools) { await claim.check(); await tools.catchUp(c.user_id); } else if (c.args.saved) await onboarding.syncBot(c.user_id, c.args.saved, { claim: claim.check });
        else if (c.args.changes) await onboarding.editBot(c.user_id, c.args.botId, c.args.changes, { claim: claim.check, was: c.args.was }); // from a form: this very bot, and only over what the form showed
        else await onboarding.editBot(c.user_id, name, { [c.args.field]: c.args.value }, { claim: claim.check });
        const changed = (c.args.changes ? Object.keys(c.args.changes) : [c.args.field]).map((f) => (f === 'displayName' ? 'name' : f)); // changes: several at once, from a form
        text = c.args.tools ? null : `Done: ${name}'s ${changed.length > 1 ? `${changed.slice(0, -1).join(', ')} and ${changed.at(-1)} are` : `${changed[0]} is`} changed.`;
      } else {
        await claim.check();
        // Nothing new starts for it, and what was waiting is dropped, before its disk goes.
        await rows('UPDATE bots SET deleted_at = coalesce(deleted_at, now()), avatar_id = NULL, avatar_png = NULL, avatar_figure = NULL, avatar_background = NULL, avatar_drawn_id = NULL WHERE id = $1 AND user_id = $2', [c.args.botId, c.user_id]);
        const dropped = await rows(`UPDATE runs SET status = 'cancelled', error = 'bot deleted', finished_at = now() WHERE bot_id = $1 AND status = 'queued' RETURNING ${RUN}`, [c.args.botId]);
        for (const run of dropped) await each('afterRun', run, { status: 'cancelled', reason: 'bot deleted' });
        for (const apps of [discordApps, slackApps]) await apps?.disable(c.user_id, c.args.botId); // unlinked now; the web process deletes the tokens
        await provisioner.removeBot(c.user_id, c.args.botId, { claim: claim.check });
        await rows('DELETE FROM page_messages WHERE bot_id = $1 AND user_id = $2', [c.args.botId, c.user_id]); // what was said with it on archie's page
        text = `${name} is gone, with its memory and files.`;
      }
    } catch (err) {
      await claim.check();
      const code = err instanceof Refused ? err.code : null;
      const full = err instanceof MachineLimitError ? err : code === 'no_room' ? err.cause : null;
      if (full) {
        const waits = await rows(`UPDATE chores SET status = 'queued', attempts = attempts - 1, waits = waits + 1, not_before = now() + $3 * interval '1 millisecond', lease_until = NULL
          WHERE id = $1 AND claim_id = $2 AND status = 'running' RETURNING 1`, [c.id, claim.id, roomDelay(full, c.waits)]);
        if (waits.length && !c.waits) await tellAsker(c, SAY.no_room);
        return;
      }
      if (code === 'name_taken' && c.attempts > 1) text = `${name} is ready. Write "${name}" and then what you need.`; // made just before a crash
      else if (Object.hasOwn(NEW_BOT, code ?? '')) { status = 'failed'; text = NEW_BOT[code](name); }
      else {
        log('chore failed', { chore: c.id, ...dbError(err) });
        if (c.attempts < MAX_TRIES) {
          await rows("UPDATE chores SET status = 'queued', not_before = now() + $3 * interval '1 millisecond', lease_until = NULL WHERE id = $1 AND claim_id = $2 AND status = 'running'", [c.id, claim.id, retryMs]);
          return;
        }
        status = 'failed';
        text = c.kind === 'new_bot' ? `I couldn't make ${name}. Try again later with /archie new.` : c.args.tools ? `The tool you turned off for ${name} stays off, but I couldn't take it out of your sandbox yet. I'll do that before anything else runs there.` : c.kind === 'edit_bot' ? `I couldn't change ${name}. Try again later with /archie edit.` : `I couldn't finish deleting ${name}. It's switched off, but its files may still be there.`;
      }
    }
    if (!(await rows("UPDATE chores SET status = $3, lease_until = NULL WHERE id = $1 AND claim_id = $2 AND status = 'running' RETURNING 1", [c.id, claim.id, status])).length) return;
    if (text) await tellAsker(c, text);
  }

  function start(table, job, from, work) {
    // Settling what a lost run left behind, deleting an account and taking a tool out of a sandbox go on for somebody taken off the list too.
    const wanted = work === doRun ? async () => await hears(job) && await keepsTools(job) : work === doChore && !goesOn(job) ? (tx) => askerInvited(job, tx) : work === guests.answer ? () => guests.wanted(job) : work === joins.look ? () => joins.wanted(job) : work === checkIns.look ? () => checkIns.wanted(job) : work === suggestions.look ? () => suggestions.wanted(job) : undefined;
    const p = claimed(table, job, from, (claim) => work(job, claim), wanted)
      .catch((err) => log(err instanceof NotInvited ? `${table} stopped: not invited` : err instanceof ClaimLost ? `${table} claim lost` : `${table} job broke`, { id: job.id, ...dbError(err) })) // its claim runs out, and it is dealt with then
      .finally(() => { busy.delete(p); if (running) wake(0); });
    busy.add(p);
  }
  let purgeAt = 0;
  async function poll() {
    const now = Date.now();
    if (now >= purgeAt) {
      await rows("DELETE FROM surface_events WHERE user_id IS NULL AND created_at < now() - interval '30 days'");
      purgeAt = now + 3_600_000;
    }
    await rows(`UPDATE chores c SET status = CASE WHEN u.deleting_at IS NOT NULL THEN 'failed' ELSE 'queued' END,
      claim_id = NULL, lease_until = NULL FROM users u WHERE u.id = c.user_id AND c.kind <> 'delete_user'
        AND ((c.status = 'running' AND c.lease_until < now())
          OR (c.status = 'queued' AND u.deleting_at IS NOT NULL))`);
    await each('tidy');
    if (botsOn && steps.length) await each('tick');
    const queues = [[takeDeletion, 'chores', doChore]];
    if (botsOn) {
      queues.push([takeChore, 'chores', doChore]);
      queues.unshift([takeLostRun, 'runs', lostRun]);
      queues.push([takeRun, 'runs', doRun]);
    }
    for (const [take, table, work] of queues) {
      while (running && busy.size < slots) {
        const from = Date.now();
        const job = await take();
        if (!job) break;
        start(table, job, from, work);
      }
    }
    // Other people's messages last, and never into the last free place: owners come first.
    // Then conversations nobody asked a bot into, and what a bot thinks of itself.
    await guests.tidy(); // whatever is switched off: what others wrote is kept for a day only
    await joins.tidy();
    await checkIns.tidy();
    await suggestions.tidy();
    await talk.tidy();
    for (const [take, table, work] of botsOn ? [...(ownApps ? [[guests.take, 'guest_messages', guests.answer], [joins.take, 'join_looks', joins.look]] : []), [checkIns.take, 'bot_check_ins', checkIns.look], [suggestions.take, 'suggestions', suggestions.look]] : []) {
      while (running && busy.size < slots - 1) {
        const from = Date.now();
        const job = await take();
        if (!job) break;
        start(table, job, from, work);
      }
    }
    if (running && botsOn) await sweep();
  }
  let polling = null;
  let again = false;
  function wake(ms) {
    if (polling) { again ||= ms === 0; return; }
    clearTimeout(timer);
    timer = setTimeout(() => {
      polling = poll().catch((err) => log('queue unreachable', dbError(err))).finally(() => {
        polling = null;
        if (running) wake(again ? 0 : pollMs);
        again = false;
      });
    }, ms);
  }

  return {
    get running() { return running; },
    async start() {
      if (!botsOn) log('bots are off: running account deletion only');
      running = true;
      wake(0);
      log('worker started');
    },
    /** Take nothing new and wait for what is going on, for at most graceMs. */
    async stop({ graceMs = 25_000 } = {}) {
      running = false;
      clearTimeout(timer);
      await polling;
      let t;
      await Promise.race([Promise.all(busy), new Promise((r) => { t = setTimeout(r, graceMs); })]);
      clearTimeout(t);
      log('worker stopped', busy.size ? { unfinished: String(busy.size) } : {});
    },
  };
}
