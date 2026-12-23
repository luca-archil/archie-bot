import { dbError } from '@archie/db';
import { firstAllowed } from '@archie/core';
// What bots suggest about their person, and the person's profile disk. A run's suggestions are put on record when it is
// over; the person is asked privately; and what they saved is written to the disk that all their bots read.
import { createMemoryStore, suggestionCard, LIMITS } from '@archie/memory';

const EXPIRE_EVERY_MS = 10 * 60_000;
const HOLD_MS = 30_000;
const HELD = "I haven't started: something you asked archie to forget isn't off your machine yet. Send this again in a few minutes.";

/** @type {import('@archie/core').CreateStep} */
/**
 * profileWrites off (the default): suggestions are still put on record and people can still save and forget them, but
 * no card is sent and nothing is written to the profile disk.
 */
export default function createOutboxStep({ db, surfaces, provisioner, log, allowed, profileWrites = false }) {
  const store = createMemoryStore(db);
  const writing = new Map(); // user → the write going on
  let asking = null;
  let expireAt = 0;

  async function ask() {
    for (let f; (f = await store.takeCard());) {
      const to = await firstAllowed(f.to ?? [], (who) => surfaces[who.surface], allowed);
      if (!to) continue;
      const { text, buttons } = suggestionCard(f);
      // Answered on the web page, too old, sent by a later try, taken off the list, or their account is going, while the chat service made us wait.
      const check = async () => { if (!await store.stillToSend(f) || !await allowed(to)) throw Object.assign(new Error('nothing to ask any more'), { name: 'NotOpen' }); };
      try {
        // Only the person's own id, never a channel: the card goes to their direct messages.
        await surfaces[to.surface].card({ workspaceId: to.workspaceId, externalUserId: to.externalUserId }, text, buttons, { check });
        await store.cardSent(f.id);
      } catch (err) { log('suggestion not delivered', { suggestion: f.id, error: err.name }); }
    }
  }

  function write(userId) {
    if (!writing.has(userId)) {
      writing.set(userId, (async () => {
        let rev;
        await provisioner.writeProfile(userId, async () => {
          const now = await store.profile(userId);
          ({ rev } = now);
          return now.text;
        });
        await store.written(userId, rev);
      })().catch(async (err) => {
        log('profile not written', { user: userId, error: err.constructor.name });
        await store.retryLater(userId).catch(() => {});
      }).finally(() => writing.delete(userId)));
    }
    return writing.get(userId);
  }

  return {
    name: 'outbox',
    async tidy() {
      if (Date.now() >= expireAt) {
        expireAt = Date.now() + EXPIRE_EVERY_MS;
        // Account deletion comes after this in the same poll, so a failure here may not stop it.
        try { if (await store.expire()) expireAt = 0; } catch (err) { log('old suggestions not dropped', dbError(err)); }
      }
    },
    async tick() {
      if (!profileWrites) return;
      // Neither is waited for: runs would have to wait too.
      asking ??= ask().catch((err) => log('suggestions not read', dbError(err))).finally(() => { asking = null; });
      for (const userId of await store.behind()) write(userId);
    },
    /**
     * What was saved or forgotten before this run is what the bot gets to see. A new fact that couldn't be written can
     * wait for the next run. A forgotten one that may still be on the disk can't, so then this run doesn't start.
     */
    async beforeRun(run) {
      let shows = true;
      try {
        await writing.get(run.user_id); // may have read the facts before the last change
        if (profileWrites && (await store.behind(run.user_id)).length) await write(run.user_id);
        // Off: a disk never written can't show a removed fact. One written while they were on still may, so it holds.
        shows = await store.showsRemoved(run.user_id) && (profileWrites || await store.everWritten(run.user_id));
      } catch (err) { log('profile not checked', { run: run.id, ...dbError(err) }); }
      if (!shows) return null;
      return run.reply_to ? { reply: HELD } : { notBefore: new Date(Date.now() + HOLD_MS) };
    },
    /** Something may have been forgotten since, while the chat service or the machine took its time. */
    ready: async (run) => !await store.showsRemoved(run.user_id) || (!profileWrites && !await store.everWritten(run.user_id)),
    async afterRun(run, result) {
      // From inside the machine: any shape is possible. Whose it is comes from the run.
      const said = Array.isArray(result.suggestions) ? result.suggestions.slice(0, LIMITS.perRun) : [];
      for (const text of said) {
        const dropped = await store.suggest({ userId: run.user_id, botId: run.bot_id, surface: run.to?.surface, workspaceId: run.to?.workspaceId }, text);
        if (dropped) log('suggestion dropped', { run: run.id, why: dropped });
      }
    },
  };
}
