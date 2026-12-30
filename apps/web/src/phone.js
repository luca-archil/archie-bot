// Where a browser wants its notifications: kept with its sign-in, and gone with it (push_devices, packages/db/src/push.js).
import { createHash } from 'node:crypto';
import { findSession, sessionHash } from './access.js';

const put = (tx, session, user, d) => tx.query('INSERT INTO push_devices (session_hash, user_id, endpoint, p256dh, auth, id) VALUES ($1, $2, $3, $4, $5, coalesce($6, gen_random_uuid()))', [sessionHash(session), user, d.endpoint, d.p256dh, d.auth, d.id ?? null]);

/** Names a sign-in to its own page, without opening anything: a page that is still open from an earlier one switches nothing for this one. */
export const signInName = (session) => createHash('sha256').update(`phone:${session}`).digest('base64url');

/** What this browser gave: its address, and the id of that switching on. Null: it gets no notifications. */
export const phoneOf = async (db, session) => (await db.query('SELECT id, endpoint FROM push_devices WHERE session_hash = $1', [sessionHash(session)])).rows[0] ?? null;

/** tx: a transaction that has the session. The address is one browser's: whoever had it there before gets nothing on it any more.
 * was: only if that switching on is still the one there. @returns {Promise<boolean>} */
export async function addPhone(tx, session, device, was = null) {
  if (was && !(await tx.query('DELETE FROM push_devices WHERE session_hash = $1 AND id::text = $2 RETURNING 1', [sessionHash(session.id), was])).rows.length) return false;
  await tx.query('DELETE FROM push_devices WHERE session_hash = $1 OR endpoint = $2', [sessionHash(session.id), device.endpoint]);
  await put(tx, session.id, session.user, device);
  return true;
}

export const dropPhone = (db, session) => db.query('DELETE FROM push_devices WHERE session_hash = $1', [sessionHash(session)]);

/** The same person signed in again in the same browser: what they switched on there goes on. */
export const movePhone = (db, from, to) => db.transaction(async (tx) => {
  const session = await findSession(tx, to, { hold: true });
  const { rows: [device] } = session ? await tx.query('DELETE FROM push_devices WHERE session_hash = $1 AND user_id = $2 RETURNING id, endpoint, p256dh, auth', [sessionHash(from), session.user]) : { rows: [] };
  if (device) await put(tx, to, session.user, device);
});
