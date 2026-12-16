import { createConnectLink } from '@archie/web/access';

const RETRY_UNKNOWN_MS = 15 * 60_000;
const RECOVERY_SPACING_MS = 30_000;
const RECOVERY_WINDOW_MS = 5 * 60_000;
const RETRY_LOGIN_MS = 60_000;

function quotaReply(until, known) {
  const when = known ? ` It resets at ${until.toISOString().slice(0, 16).replace('T', ' ')} UTC.`
    : ' Claude did not give a reset time.';
  return `Your Claude plan reached its usage limit.${when}`;
}

/** Notices go to the owner even when the triggering run was in a channel. */
export function createLimitNotifier({ db, surfaces, origin, allowed = () => false }) {
  return async (run, notice) => {
    const { rows } = await db.query(
      `SELECT i.surface, i.workspace_id AS "workspaceId", i.external_user_id AS "externalUserId"
       FROM runs r JOIN users u ON u.id = r.user_id JOIN identities i ON i.user_id = u.id
       WHERE r.id = $1 AND u.deleting_at IS NULL
       ORDER BY (i.surface = r.reply_to->>'surface' AND i.workspace_id = r.reply_to->>'workspaceId') DESC NULLS LAST,
         i.created_at, i.id`, [run.id]);
    const target = rows.find(allowed);
    if (!target || !surfaces[target.surface]) return;
    let text = notice.text;
    if (notice.kind === 'login_expired') {
      const link = await createConnectLink(db, { ...target, origin });
      if (!link) return;
      text += `
${link}
It works once, for 15 minutes, and only for you.`;
    }
    await surfaces[target.surface].dm(target, text);
  };
}

/** Worker decisions. A reply means finish the foreground run without starting Claude. */
export function createLimitStep({ db, notify, clock = Date.now }) {
  let purgeAt = 0;
  return {
    name: 'limits',

    async tick() {
      const now = clock();
      if (now < purgeAt) return;
      await db.query("DELETE FROM surface_events WHERE user_id IS NULL AND created_at < $1::timestamptz - interval '30 days'", [new Date(now)]);
      purgeAt = now + 3_600_000;
    },

    async beforeRun(run) {
      const now = clock();
      const { rows: [state] } = await db.query(
        `WITH person AS (
           SELECT u.id, u.limited_until, u.background_resume_after,
             u.login_expired_at, u.claude_signed_in, u.deleting_at,
             r.reply_to IS NULL AS background,
             r.created_at <= u.limited_until + $5 * interval '1 millisecond' AS backlog
           FROM runs r JOIN users u ON u.id = r.user_id
           WHERE r.id = $1 AND r.claim_id IS NOT DISTINCT FROM $4::uuid FOR UPDATE OF u
         ), slot AS (
           UPDATE users u SET background_resume_after = $2::timestamptz + $3 * interval '1 millisecond'
           FROM person p WHERE u.id = p.id AND p.background AND p.backlog
             AND p.claude_signed_in AND p.deleting_at IS NULL
             AND p.limited_until <= $2 AND p.background_resume_after <= $2
           RETURNING 1
         ) SELECT *, EXISTS (SELECT 1 FROM slot) AS started FROM person`, [run.id, new Date(now), RECOVERY_SPACING_MS, run.claim_id ?? null, RECOVERY_WINDOW_MS]);
      if (!state) return;
      if (state.deleting_at) return { reply: 'Your account is being deleted.' };
      if (!state.claude_signed_in && state.login_expired_at) {
        return state.background ? { notBefore: new Date(now + RETRY_LOGIN_MS) }
          : { reply: 'Your Claude login expired. Use the sign-in link I sent you.' };
      }
      if (+state.limited_until > now) {
        return state.background ? { notBefore: state.limited_until }
          : { reply: 'Your Claude plan is still at its usage limit.' };
      }
      if (state.background && state.backlog && !state.started && +state.background_resume_after > now) {
        return { notBefore: state.background_resume_after };
      }
    },

    async afterRun(run, result) {
      const now = new Date(clock());
      if (result?.loginExpired) {
        const { rows } = await db.query(
          `UPDATE users u SET login_expired_at = $2
           FROM runs r WHERE r.id = $1 AND u.id = r.user_id AND u.deleting_at IS NULL
             AND r.claim_id IS NOT DISTINCT FROM $3::uuid
             AND (u.claude_checked_at IS NULL OR u.claude_checked_at <= r.started_at)
             AND (u.login_expired_at IS NULL OR u.login_expired_at < u.claude_checked_at)
           RETURNING u.id`, [run.id, now, run.claim_id ?? null]);
        if (rows.length) await notify(run, { kind: 'login_expired', text: 'Your Claude login expired. Sign in again here:' });
        return;
      }
      if (!result?.limitHit) {
        if (result?.status === 'succeeded') {
          // A successful probe ends an unknown quota episode. Retain the
          // reset time so outstanding background work stays paced.
          await db.query(
            `UPDATE users u SET limit_noticed_at = NULL FROM runs r
             WHERE r.id = $1 AND u.id = r.user_id AND u.deleting_at IS NULL
               AND r.claim_id IS NOT DISTINCT FROM $2::uuid
               AND r.started_at >= u.limited_until AND u.limit_noticed_at IS NOT NULL`,
            [run.id, run.claim_id ?? null]);
        }
        return;
      }

      const reset = Date.parse(result.limitHit.resetsAt);
      const known = Number.isFinite(reset) && reset > +now;
      const until = new Date(known ? reset : +now + RETRY_UNKNOWN_MS);
      const { rows: [state] } = await db.query(
        `WITH person AS (
           SELECT u.id, u.limited_until,
             (u.limit_noticed_at IS NULL OR ($4 AND u.limited_until <= $2)) AS announce
           FROM users u JOIN runs r ON r.user_id = u.id
           WHERE r.id = $1 AND u.deleting_at IS NULL AND r.claim_id IS NOT DISTINCT FROM $5::uuid
             AND (u.claude_checked_at IS NULL OR u.claude_checked_at <= r.started_at)
           FOR UPDATE OF u
         )
         UPDATE users u SET limited_until = greatest(u.limited_until, $3::timestamptz),
           limit_noticed_at = CASE WHEN p.announce THEN $2::timestamptz ELSE u.limit_noticed_at END,
           background_resume_after = greatest(u.background_resume_after, $3::timestamptz)
         FROM person p WHERE u.id = p.id
           AND (p.limited_until <= $2 OR p.limited_until IS NULL OR $4)
         RETURNING p.announce`, [run.id, now, until, known, run.claim_id ?? null]);
      if (state?.announce) await notify(run, { kind: 'usage_limit', text: quotaReply(until, known) });
    },
  };
}

export default function limits(options) {
  return createLimitStep({ ...options, notify: createLimitNotifier(options) });
}
