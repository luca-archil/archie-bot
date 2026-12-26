import { dbError } from '@archie/db';
import { firstAllowed, SIGN_IN_SURFACES } from '@archie/core';
import { createConnectLink } from '@archie/web/access';

const RETRY_UNKNOWN_MS = 15 * 60_000;
const RECOVERY_SPACING_MS = 30_000;
const RECOVERY_WINDOW_MS = 5 * 60_000;
const RETRY_LOGIN_MS = 60_000;

export function quotaReset(limitHit, now) {
  if (!limitHit || typeof limitHit !== 'object') return null;
  const reset = Date.parse(limitHit.resetsAt);
  const known = Number.isFinite(reset) && reset > +now;
  return { known, until: new Date(known ? reset : +now + RETRY_UNKNOWN_MS) };
}

function quotaReply(until, known) {
  const when = known ? ` It resets at ${until.toISOString().slice(0, 16).replace('T', ' ')} UTC.`
    : ' Claude did not give a reset time.';
  return `Your Claude plan reached its usage limit.${when}`;
}

/** Notices go to the owner even when the triggering run was in a channel. */
export function createLimitNotifier({ db, surfaces, origin, allowed = () => false }) {
  return async (run, notice) => {
    let target;
    let text = notice.text;
    try {
      const { rows } = await db.query(
        `SELECT i.surface, i.workspace_id AS "workspaceId", i.external_user_id AS "externalUserId"
         FROM users u JOIN identities i ON i.user_id = u.id
         WHERE u.id = $1 AND u.deleting_at IS NULL AND ($4 <> 'login_expired' OR NOT u.claude_signed_in)
         ORDER BY (i.surface = $2 AND i.workspace_id = $3) DESC NULLS LAST, i.created_at, i.id`,
        [run.user_id, run.to?.surface ?? null, run.to?.workspaceId ?? null, notice.kind]);
      target = await firstAllowed(rows, (identity) => surfaces[identity.surface], allowed);
      if (!target) return false;
      if (notice.kind === 'login_expired') {
        const link = SIGN_IN_SURFACES.includes(target.surface) ? await createConnectLink(db, { ...target, origin }) : origin;
        if (!link) return false;
        text += link === origin ? `\n${origin}` : `
${link}
It works once, for 15 minutes, and only for you.`;
      }
    } catch (err) {
      // No message was attempted. It is safe to retry.
      throw Object.assign(new Error('Could not prepare the owner notice', { cause: err }), { refused: true });
    }
    const check = async () => { if (!await allowed(target)) throw Object.assign(new Error('not invited any more'), { refused: true }); };
    await check(); // making the link took a moment
    await surfaces[target.surface].dm(target, text, { check });
    return true;
  };
}

/** Worker decisions. A reply means finish the foreground run without starting Claude. */
export function createLimitStep({ db, notify, log = () => {}, clock = Date.now }) {
  let noticesAt = 0;
  let checking = null;

  async function tellExpired(run) {
    const now = new Date(clock());
    const { rows: [claimed] } = await db.query(
      `UPDATE users SET login_noticed_at = $2, login_notice_retry_at = NULL WHERE id = $1 AND deleting_at IS NULL
       AND NOT claude_signed_in AND login_expired_at IS NOT NULL AND login_noticed_at IS NULL
       AND (login_notice_retry_at IS NULL OR login_notice_retry_at <= $2) RETURNING 1`, [run.user_id, now]);
    if (!claimed) return;
    let retry;
    try {
      retry = await notify(run, { kind: 'login_expired', text: 'Your Claude login expired. Sign in again here:' }) === false;
    } catch (err) {
      retry = !!err.refused;
      log('expiry notice failed', { retry, error: err.name });
    }
    if (retry) {
      await db.query(`UPDATE users SET login_noticed_at = NULL, login_notice_retry_at = $3
        WHERE id = $1 AND login_noticed_at = $2 AND deleting_at IS NULL`, [run.user_id, now, new Date(+now + RETRY_LOGIN_MS)]);
    }
  }

  async function tellLimit(run) {
    const { rows: [claimed] } = await db.query(
      `UPDATE users SET limit_notice_pending = false, limit_noticed_at = $2
       WHERE id = $1 AND deleting_at IS NULL AND limit_notice_pending
       RETURNING limited_until, limit_reset_known`, [run.user_id, new Date(clock())]);
    if (claimed) await notify(run, { kind: 'usage_limit', text: quotaReply(claimed.limited_until, claimed.limit_reset_known) });
  }

  async function pendingNotices(now) {
    const { rows } = await db.query(
      `SELECT id AS user_id, limit_notice_pending, (login_expired_at IS NOT NULL AND NOT claude_signed_in
         AND login_noticed_at IS NULL AND (login_notice_retry_at IS NULL OR login_notice_retry_at <= $1)) AS expired
       FROM users WHERE deleting_at IS NULL AND (limit_notice_pending OR (login_expired_at IS NOT NULL AND NOT claude_signed_in
         AND login_noticed_at IS NULL AND (login_notice_retry_at IS NULL OR login_notice_retry_at <= $1)))`, [new Date(now)]);
    for (const user of rows) {
      if (user.expired) await tellExpired(user);
      if (user.limit_notice_pending) await tellLimit(user);
    }
  }
  return {
    name: 'limits',

    async tick() {
      const now = clock();
      if (!checking && now >= noticesAt) {
        noticesAt = now + 1000;
        checking = pendingNotices(now).catch((err) => log('Claude notice check failed', dbError(err)))
          .finally(() => { checking = null; });
      }
    },

    async beforeRun(run) {
      const now = clock();
      const { rows: [state] } = await db.query(
        `WITH person AS (
           SELECT u.id, u.limited_until, u.background_resume_after, u.quota_epoch,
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
          : { reply: 'Your Claude login expired. Use the sign-in link from archie or run /archie sign-in for a fresh one.' };
      }
      if (+state.limited_until > now) {
        return state.background ? { notBefore: state.limited_until, quotaEpoch: state.quota_epoch }
          : { reply: 'Your Claude plan is still at its usage limit.' };
      }
      if (state.background && state.backlog && !state.started && +state.background_resume_after > now) {
        return { notBefore: state.background_resume_after, quotaEpoch: state.quota_epoch };
      }
    },

    async afterRun(run, result) {
      if (result?.loginExpired) await tellExpired(run);
      else if (result?.limitHit) await tellLimit(run);
    },
  };
}

export default function limits(options) {
  return createLimitStep({ ...options, notify: createLimitNotifier(options) });
}
