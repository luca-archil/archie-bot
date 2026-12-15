// Worker: takes runs off the queue (the runs table), runs the bot in its user's sandbox and puts the reply in the
// thread it came from. Also makes and deletes bots asked for in chat (the chores table). Any number of workers can run.
//
// What a worker takes is leased to it. If the worker dies, a run is closed as interrupted and the person is told: it may
// have done half its work, so it isn't simply run again. Making or deleting a bot is safe to repeat, so that is.
import { randomUUID } from 'node:crypto';
import { ImageNotApprovedError, UnresolvedRunError } from '@archie/provision';
import { Refused } from '@archie/web';
import { createConnectLink } from '@archie/web/access';

const MAX_TRIES = 10;
const WORKING = 'On it…';
const SAY = {
  interrupted: 'I was interrupted and may have done only part of this. Send it again if you still need it.',
  stuck: "I couldn't start: something from before may still be running on your machine. Try again in a few minutes.",
  failed: 'Something went wrong on my side and I could not finish this. Try again in a few minutes.',
  old_machine: 'Your machine needs an update before I can work. Open this and press the button:',
  key_pending: "Your API key is still being changed on your machine. Open this to finish that:",
  signed_out: 'Sign in to Claude again here:',
};
const NEW_BOT = {
  name_taken: (n) => `You already have a bot called ${n}.`, too_many_bots: () => 'You have the most bots you can have. Delete one first with /archie delete <name>.',
  no_machine: () => 'You need a machine first. Write to me and I\'ll send you a link.', bad_name: () => 'That name can\'t be used.', bad_job: () => 'Say what the bot should do.',
};

/**
 * @param {object} o
 * @param {object} o.db
 * @param {ReturnType<import('@archie/provision').createProvisioner>|null} o.provisioner   null or not approved: nothing is taken
 * @param {ReturnType<import('@archie/web').createOnboarding>} o.onboarding
 * @param {Record<string, import('@archie/core').Surface>} o.surfaces
 * @param {string} o.origin
 * @param {(event: string, fields?: Record<string, string>) => void} [o.log]
 */
export function createWorker({ db, provisioner, onboarding, surfaces, origin, log = () => {}, slots = 10, pollMs = 1000, leaseMs = 60_000, editMs = 1500, retryMs = 30_000 }) {
  const me = randomUUID();
  const rows = async (sql, params) => (await db.query(sql, params)).rows;
  const LEASE = `now() + ${Number(leaseMs)} * interval '1 millisecond'`;
  const busy = new Set();
  let running = false;
  let timer = null;

  /** Keep a row leased while fn works. mine() renews it and says whether it is still ours. */
  async function leased(table, id, fn) {
    const mine = async () => (await rows(`UPDATE ${table} SET lease_until = ${LEASE} WHERE id = $1 AND worker_id = $2 AND status = 'running' RETURNING 1`, [id, me])).length > 0;
    const beat = setInterval(() => { mine().catch(() => {}); }, leaseMs / 4);
    try { return await fn(mine); } finally { clearInterval(beat); }
  }
  const signInLink = async (userId, { surface, workspaceId }) => {
    const [who] = await rows('SELECT external_user_id AS id FROM identities WHERE user_id = $1 AND surface = $2 AND workspace_id = $3 ORDER BY created_at LIMIT 1', [userId, surface, workspaceId]);
    if (!who) return null;
    return { to: { externalUserId: who.id }, url: await createConnectLink(db, { origin, surface, workspaceId, externalUserId: who.id }) };
  };
  async function sendLink(run, why) {
    const l = await signInLink(run.user_id, run.reply_to);
    if (l) await surfaces[run.reply_to.surface].dm(l.to, `${why}\n${l.url}\nIt works once, for 15 minutes, and only for you.`);
  }

  async function takeRun() {
    // The oldest message of each bot first, also when that one has to wait. The database allows one running run per bot.
    const taken = await rows(
      `UPDATE runs SET status = 'running', started_at = now(), worker_id = $1, lease_until = ${LEASE}, attempts = attempts + 1
       WHERE id = (SELECT r.id FROM runs r JOIN bots b ON b.id = r.bot_id AND b.deleted_at IS NULL
         WHERE r.status = 'queued' AND r.reply_to IS NOT NULL AND (r.not_before IS NULL OR r.not_before <= now())
           AND NOT EXISTS (SELECT 1 FROM runs o WHERE o.bot_id = r.bot_id AND (o.status = 'running' OR (o.status = 'queued' AND (o.created_at, o.id) < (r.created_at, r.id))))
         ORDER BY r.created_at, r.id LIMIT 1 FOR UPDATE OF r SKIP LOCKED)
       RETURNING id, user_id, bot_id, event, reply_to, attempts`, [me]).catch((err) => { if (err.code === '23505') return []; throw err; });
    return taken[0] ?? null;
  }

  async function doRun(run, mine) {
    const surface = surfaces[run.reply_to.surface];
    const to = run.reply_to;
    const key = [to.surface, to.workspaceId, to.channelId, to.threadId, run.user_id];
    const THREAD = 'surface = $1 AND workspace_id = $2 AND channel_id = $3 AND thread_id = $4 AND user_id = $5';
    const [thread] = await rows(`SELECT session_id FROM threads WHERE ${THREAD} AND bot_id = $6`, [...key, run.bot_id]);

    // One message that shows what the bot is saying, at most one edit at a time, and the reply in the end.
    let shown = null;
    let wanted = null;
    let editing = null;
    let nextAt = 0;
    const show = (text) => {
      wanted = surface.parts(text)[0];
      editing ??= (async () => {
        while (wanted !== null && shown) {
          const pause = nextAt - Date.now();
          if (pause > 0) await new Promise((r) => { setTimeout(r, pause); });
          const now = wanted;
          wanted = null;
          nextAt = Date.now() + editMs;
          if (now) await surface.edit(shown, now).catch(() => {}); // only a preview
        }
      })().finally(() => { editing = null; });
    };
    const answer = async (text) => {
      wanted = null;
      await editing;
      const [head, ...more] = surface.parts(text);
      await (shown ? surface.edit(shown, head).catch(() => surface.reply(to, head)) : surface.reply(to, head));
      for (const part of more) await surface.reply(to, part);
    };
    const end = (status, error = null) => rows("UPDATE runs SET status = $3, error = $4, finished_at = now(), lease_until = NULL WHERE id = $1 AND worker_id = $2 AND status = 'running'", [run.id, me, status, error]);
    const tell = async (text) => { try { await answer(text); return null; } catch (err) { log('reply not delivered', { run: run.id, error: err.message }); return 'reply not delivered'; } };

    shown = await surface.reply(to, WORKING).catch(() => null);
    let out;
    try {
      out = await provisioner.runBot(run.user_id, run.bot_id, { event: run.event, runId: run.id, approvedOnly: true, onText: show, ...(thread?.session_id ? { resumeSessionId: thread.session_id } : {}) });
    } catch (err) {
      log('run failed', { run: run.id, error: err.name });
      if (!await mine()) return;
      if (err instanceof UnresolvedRunError && !err.started && run.attempts < MAX_TRIES) {
        if (shown) await surface.edit(shown, 'Waiting for something from before to finish on your machine…').catch(() => {});
        await rows("UPDATE runs SET status = 'queued', not_before = now() + $3 * interval '1 millisecond', lease_until = NULL WHERE id = $1 AND worker_id = $2", [run.id, me, retryMs]);
        return;
      }
      const why = err instanceof ImageNotApprovedError ? 'old_machine' : err.code === 'key_pending' ? 'key_pending' : err instanceof UnresolvedRunError && !err.started ? 'stuck' : 'failed';
      const link = ['old_machine', 'key_pending'].includes(why);
      await tell(link ? "I can't work right now. I've sent you a direct message about it." : SAY[why]);
      if (link) await sendLink(run, SAY[why]).catch((e) => log('link not sent', { error: e.message }));
      await end('failed', why);
      return;
    }
    const { result } = out;
    // Someone else closed it as interrupted and has told the person.
    if (!await mine()) { log('run lost', { run: run.id }); return; }
    const undelivered = await tell(result?.reply || SAY.failed);
    if (result?.loginExpired) {
      await db.query('UPDATE users SET claude_signed_in = false WHERE id = $1', [run.user_id]);
      await sendLink(run, SAY.signed_out).catch((e) => log('link not sent', { error: e.message }));
    }
    // A session that led to an unexplained error may be what's broken. The next message starts a new one.
    const keep = result && result.reason !== 'error' ? result.sessionId ?? null : null;
    await db.query(`UPDATE threads SET session_id = $7, updated_at = now() WHERE ${THREAD} AND bot_id = $6`, [...key, run.bot_id, keep]);
    const tokens = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreationTokens'].reduce((n, k) => n + (Number(result?.usage?.[k]) || 0), 0);
    if (tokens) await db.query("INSERT INTO usage_events (user_id, bot_id, run_id, kind, quantity) VALUES ($1, $2, $3, 'model_tokens', $4)", [run.user_id, run.bot_id, run.id, tokens]);
    if (result?.status === 'succeeded') await end('succeeded', undelivered);
    else await end('failed', result?.reason ?? 'no result');
  }

  async function takeChore() {
    const taken = await rows(
      `UPDATE chores SET status = 'running', worker_id = $1, lease_until = ${LEASE}, attempts = attempts + 1
       WHERE id = (SELECT c.id FROM chores c WHERE c.status = 'queued' AND (c.not_before IS NULL OR c.not_before <= now())
         AND NOT EXISTS (SELECT 1 FROM chores o WHERE o.user_id = c.user_id AND (o.status = 'running' OR (o.status = 'queued' AND (o.created_at, o.id) < (c.created_at, c.id))))
         ORDER BY c.created_at, c.id LIMIT 1 FOR UPDATE OF c SKIP LOCKED)
       RETURNING id, user_id, kind, args, tell, attempts`, [me]).catch((err) => { if (err.code === '23505') return []; throw err; });
    return taken[0] ?? null;
  }

  async function doChore(c, mine) {
    const { name } = c.args;
    let text;
    let status = 'done';
    try {
      if (c.kind === 'new_bot') {
        await onboarding.createBot(c.user_id, c.args);
        text = `${name} is ready. Write "${name}" and then what you need.`;
      } else {
        // Nothing new starts for it, and what was waiting is dropped, before its disk goes.
        await rows('UPDATE bots SET deleted_at = coalesce(deleted_at, now()) WHERE id = $1 AND user_id = $2', [c.args.botId, c.user_id]);
        await rows("UPDATE runs SET status = 'cancelled', finished_at = now() WHERE bot_id = $1 AND status = 'queued'", [c.args.botId]);
        await provisioner.removeBot(c.user_id, c.args.botId);
        text = `${name} is gone, with its memory and files.`;
      }
    } catch (err) {
      const code = err instanceof Refused ? err.code : null;
      if (code === 'name_taken' && c.attempts > 1) text = `${name} is ready. Write "${name}" and then what you need.`; // made just before a crash
      else if (Object.hasOwn(NEW_BOT, code ?? '')) { status = 'failed'; text = NEW_BOT[code](name); }
      else {
        log('chore failed', { chore: c.id, error: err.name });
        if (c.attempts < MAX_TRIES) {
          await rows("UPDATE chores SET status = 'queued', not_before = now() + $3 * interval '1 millisecond', lease_until = NULL WHERE id = $1 AND worker_id = $2 AND status = 'running'", [c.id, me, retryMs]);
          return;
        }
        status = 'failed';
        text = c.kind === 'new_bot' ? `I couldn't make ${name}. Try again later with /archie new.` : `I couldn't finish deleting ${name}. It's switched off, but its files may still be there.`;
      }
    }
    if (!await mine()) return;
    await rows('UPDATE chores SET status = $3, lease_until = NULL WHERE id = $1 AND worker_id = $2', [c.id, me, status]);
    await surfaces[c.tell.surface].dm(c.tell, text).catch((err) => log('could not tell', { chore: c.id, error: err.message }));
  }

  /** What dead workers left behind. */
  async function reap() {
    const lost = await rows("UPDATE runs SET status = 'failed', error = 'interrupted', finished_at = now(), lease_until = NULL WHERE status = 'running' AND lease_until < now() RETURNING id, reply_to");
    for (const r of lost) await surfaces[r.reply_to?.surface]?.reply(r.reply_to, SAY.interrupted).catch((err) => log('could not tell', { run: r.id, error: err.message }));
    await rows("UPDATE chores SET status = 'queued', lease_until = NULL WHERE status = 'running' AND lease_until < now()");
  }

  function start(table, job, work) {
    const p = leased(table, job.id, (mine) => work(job, mine))
      .catch((err) => log(`${table} job broke`, { id: job.id, error: err.name })) // its lease runs out, and it is dealt with then
      .finally(() => { busy.delete(p); if (running) wake(0); });
    busy.add(p);
  }
  async function poll() {
    await reap();
    for (const [take, table, work] of [[takeChore, 'chores', doChore], [takeRun, 'runs', doRun]]) {
      while (running && busy.size < slots) {
        const job = await take();
        if (!job) break;
        start(table, job, work);
      }
    }
  }
  let polling = null;
  let again = false;
  function wake(ms) {
    if (polling) { again ||= ms === 0; return; }
    clearTimeout(timer);
    timer = setTimeout(() => {
      polling = poll().catch((err) => log('queue unreachable', { error: err.name })).finally(() => {
        polling = null;
        if (running) wake(again ? 0 : pollMs);
        again = false;
      });
    }, ms);
  }

  return {
    get running() { return running; },
    async start() {
      if (!provisioner?.approved) { log('bots are off: no sandbox image has passed the step 4 gate'); return; }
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
