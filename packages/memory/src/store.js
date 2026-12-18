// Suggested and saved facts. Every change is one statement that names the person it is for, so an id from a button, a
// command or the web page can't reach anybody else's.
import { checkFact, fingerprint } from './rules.js';

// savedBytes: a run's prompt has room for 20,000 bytes of profile/index.md (runtime-cc/src/prompt.js), with its heading.
export const LIMITS = Object.freeze({ perRun: 3, perDay: 10, pending: 10, saved: 100, savedBytes: 19_000, days: 7 });
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const OPEN = `status = 'pending' AND created_at > now() - interval '${LIMITS.days} days'`;
const OWNER = 'owner AS (SELECT id FROM users WHERE id = $1 AND deleting_at IS NULL FOR SHARE)';
// The profile disk is behind from here on; see the worker's outbox step.
const ROOM = (text) => `octet_length(${text}) + 3`; // "- " and a line end
const REMOVED = (from) => `INSERT INTO profiles (user_id, rev, removed_rev) SELECT user_id, 1, 1 FROM ${from}
  ON CONFLICT (user_id) DO UPDATE SET rev = profiles.rev + 1, removed_rev = profiles.rev + 1, retry_at = now(),
    saved_facts = greatest(0, profiles.saved_facts - 1), saved_bytes = greatest(0, profiles.saved_bytes - (SELECT sum(${ROOM('text')}) FROM ${from}))`;

/** profile/index.md, which every bot of the person has in its prompt. */
export function profileText(facts) {
  if (!facts.length) return 'Nothing saved yet.\n';
  return `Facts the user chose to share with all their bots.\n\n${facts.map((f) => `- ${f}`).join('\n')}\n`;
}

const EXPIRE_ROWS = 500;

export function createMemoryStore(db) {
  const rows = async (sql, params) => (await db.query(sql, params)).rows;
  const valid = (id) => typeof id === 'string' && UUID.test(id);
  return {
    /**
     * A bot's suggestion. userId, botId and where to ask come from the run it was made in, never from the bot.
     * @returns {Promise<string|null>}  why it was dropped; null if the person will be asked
     */
    async suggest({ userId, botId, surface = null, workspaceId = null }, input) {
      const { text, refused } = checkFact(input);
      if (refused) return refused;
      const made = await rows(
        `WITH ${OWNER}
         INSERT INTO profile_facts (user_id, bot_id, text, fingerprint, surface, workspace_id)
         SELECT owner.id, b.id, $3, $4, $5, $6 FROM owner JOIN bots b ON b.id = $2 AND b.user_id = owner.id AND b.deleted_at IS NULL
         WHERE (SELECT count(*) FROM profile_facts WHERE user_id = $1 AND ${OPEN}) < ${LIMITS.pending}
           AND (SELECT count(*) FROM profile_facts WHERE user_id = $1 AND created_at > now() - interval '1 day') < ${LIMITS.perDay}
         ON CONFLICT (user_id, fingerprint) WHERE status <> 'expired' DO NOTHING RETURNING 1`,
        [userId, botId, text, fingerprint(text), surface, workspaceId]);
      return made.length ? null : 'known_or_too_many';
    },

    /**
     * The person's answer to a suggestion. The first one counts; asking again says what it was.
     * @returns {Promise<{ status: 'saved'|'discarded'|'expired'|'full', text?: string }|null>}  null: no such suggestion of theirs
     */
    async decide(userId, id, save) {
      if (!valid(id)) return null;
      const done = save
        ? await rows(
          `WITH ${OWNER}, f AS (
             SELECT user_id, ${ROOM('text')} AS room FROM profile_facts WHERE id = $2 AND user_id = (SELECT id FROM owner) AND ${OPEN} FOR UPDATE),
           changed AS (
             INSERT INTO profiles (user_id, rev, saved_facts, saved_bytes) SELECT user_id, 1, 1, room FROM f
             ON CONFLICT (user_id) DO UPDATE SET rev = profiles.rev + 1, retry_at = now(),
               saved_facts = profiles.saved_facts + 1, saved_bytes = profiles.saved_bytes + excluded.saved_bytes
               WHERE profiles.saved_facts < ${LIMITS.saved} AND profiles.saved_bytes + excluded.saved_bytes <= ${LIMITS.savedBytes} RETURNING user_id)
           UPDATE profile_facts SET status = 'saved', decided_at = now() FROM changed
           WHERE profile_facts.id = $2 AND profile_facts.user_id = changed.user_id AND ${OPEN} RETURNING status, text`, [userId, id])
        : await rows(`UPDATE profile_facts SET status = 'discarded', text = NULL, decided_at = now()
            WHERE id = $2 AND user_id = $1 AND ${OPEN} RETURNING status`, [userId, id]);
      if (done.length) return done[0];
      const [now] = await rows(`SELECT CASE WHEN ${OPEN} THEN 'full' WHEN status = 'pending' THEN 'expired' ELSE status END AS status,
        CASE WHEN status = 'saved' THEN text END AS text FROM profile_facts WHERE id = $2 AND user_id = $1`, [userId, id]);
      return now ?? null;
    },

    /** Saved facts and open suggestions, oldest first. */
    async list(userId) {
      const all = await rows(`SELECT f.id, f.status, f.text, b.name AS bot FROM profile_facts f LEFT JOIN bots b ON b.id = f.bot_id
        WHERE f.user_id = $1 AND (f.status = 'saved' OR (f.status = 'pending' AND f.created_at > now() - interval '${LIMITS.days} days'))
        ORDER BY f.created_at, f.id`, [userId]);
      const pick = (status) => all.filter((f) => f.status === status).map(({ id, text, bot }) => ({ id, text, bot }));
      return { facts: pick('saved'), suggestions: pick('pending') };
    },

    /** Remove a saved fact for good. `what`: its id, the start of it that the list shows, or the fact itself. */
    async forget(userId, what) {
      if (typeof what !== 'string' || !what.trim() || what.length > 1200) return false;
      const code = /^[0-9a-f-]{8,36}$/i.test(what.trim()) ? what.trim().toLowerCase() : null;
      return (await rows(
        `WITH mine AS (SELECT id FROM profile_facts WHERE user_id = $1 AND status = 'saved' AND (fingerprint = $3 OR left(id::text, length($2::text)) = $2::text)),
         gone AS (DELETE FROM profile_facts WHERE id IN (SELECT id FROM mine) AND (SELECT count(*) FROM mine) = 1 RETURNING user_id, text),
         changed AS (${REMOVED('gone')})
         SELECT 1 FROM gone`, [userId, code, fingerprint(what)])).length > 0;
    },

    // The rest is for the worker.

    /** Take one suggestion (and its person's chat accounts, where the run was first) whose person hasn't been asked yet. One that isn't marked as sent comes back later, 5 times at most. */
    async takeCard() {
      return (await rows(
        `UPDATE profile_facts f SET card_after = now() + interval '2 minutes', card_tries = card_tries + 1
         WHERE f.id = (SELECT p.id FROM profile_facts p JOIN users u ON u.id = p.user_id AND u.deleting_at IS NULL
           WHERE p.status = 'pending' AND p.card_sent_at IS NULL AND p.card_after <= now() AND p.card_tries < 5
             AND p.created_at > now() - interval '${LIMITS.days} days'
           ORDER BY p.created_at LIMIT 1 FOR UPDATE OF p SKIP LOCKED)
         RETURNING f.id, f.card_tries AS try, f.user_id, f.text, (SELECT name FROM bots WHERE id = f.bot_id) AS bot,
           (SELECT jsonb_agg(jsonb_build_object('surface', i.surface, 'workspaceId', i.workspace_id, 'externalUserId', i.external_user_id)
              ORDER BY (i.surface = f.surface AND i.workspace_id = f.workspace_id) DESC NULLS LAST, i.created_at, i.id)
            FROM identities i WHERE i.user_id = f.user_id) AS "to"`))[0] ?? null;
    },
    /** Is there still something to ask, and is this card the latest try? An older one that hung may not add a second card. */
    stillToSend: async ({ id, try: n }) => (await rows(`SELECT 1 FROM profile_facts WHERE id = $1 AND card_tries = $2 AND card_sent_at IS NULL AND ${OPEN} AND EXISTS (SELECT 1 FROM users u WHERE u.id = user_id AND u.deleting_at IS NULL)`, [id, n])).length > 0,
    cardSent: (id) => rows('UPDATE profile_facts SET card_sent_at = now() WHERE id = $1', [id]),

    /** People whose profile disk doesn't show their saved facts yet. */
    async behind(userId = null) {
      return (await rows(`SELECT p.user_id FROM profiles p JOIN users u ON u.id = p.user_id
        WHERE p.written_rev < p.rev AND u.deleting_at IS NULL AND u.profile_disk_id IS NOT NULL
          AND (p.user_id = $1 OR ($1::uuid IS NULL AND p.retry_at <= now())) ORDER BY p.retry_at LIMIT 20`, [userId])).map((r) => r.user_id);
    },
    /** Does the person's profile disk still show a fact they removed? */
    async showsRemoved(userId) {
      return (await rows(`SELECT 1 FROM profiles p JOIN users u ON u.id = p.user_id
        WHERE p.user_id = $1 AND p.written_rev < p.removed_rev AND u.profile_disk_id IS NOT NULL`, [userId])).length > 0;
    },
    /** Has anything ever been written to the person's profile disk? */
    async everWritten(userId) {
      return (await rows('SELECT 1 FROM profiles WHERE user_id = $1 AND written_rev > 0', [userId])).length > 0;
    },
    /** What the disk should show, and which revision that is, read together. */
    async profile(userId) {
      const [p] = await rows(`SELECT rev::text AS rev, coalesce((SELECT jsonb_agg(text ORDER BY decided_at, id) FROM profile_facts
        WHERE user_id = $1 AND status = 'saved'), '[]') AS facts FROM profiles WHERE user_id = $1`, [userId]);
      return { rev: p?.rev ?? '0', text: profileText(p?.facts ?? []) };
    },
    written: (userId, rev) => rows('UPDATE profiles SET written_rev = greatest(written_rev, $2::bigint) WHERE user_id = $1', [userId, rev]),
    retryLater: (userId) => rows("UPDATE profiles SET retry_at = now() + interval '30 seconds' WHERE user_id = $1", [userId]),

    /** Drop the text of suggestions nobody answered in time, and later their rows. */
    /** Never waits for a row someone else holds: account deletion waits for this. @returns {Promise<boolean>}  is there more to do at once? */
    async expire() {
      const some = (where) => `id IN (SELECT id FROM profile_facts WHERE ${where} LIMIT ${EXPIRE_ROWS} FOR UPDATE SKIP LOCKED) RETURNING 1`;
      const old = await rows(`UPDATE profile_facts SET status = 'expired', text = NULL, decided_at = now()
        WHERE ${some(`status = 'pending' AND created_at <= now() - interval '${LIMITS.days} days'`)}`);
      const gone = await rows(`DELETE FROM profile_facts WHERE ${some("status = 'expired' AND decided_at < now() - interval '30 days'")}`);
      return Math.max(old.length, gone.length) === EXPIRE_ROWS;
    },
  };
}
