// Where a browser wants its notifications: kept with its sign-in, and gone with it (push_devices, packages/db/src/push.js).
import { findSession, sessionHash } from './access.js';

const put = (tx, session, user, d) => tx.query('INSERT INTO push_devices (session_hash, user_id, endpoint, p256dh, auth) VALUES ($1, $2, $3, $4, $5)', [sessionHash(session), user, d.endpoint, d.p256dh, d.auth]);

/** The address this browser gave, or null: it gets none. */
export const phoneOf = async (db, session) => (await db.query('SELECT endpoint FROM push_devices WHERE session_hash = $1', [sessionHash(session)])).rows[0]?.endpoint ?? null;

/** tx: a transaction that has the session. The address is one browser's: whoever had it there before gets nothing on it any more. */
export async function addPhone(tx, session, device) {
  await tx.query('DELETE FROM push_devices WHERE session_hash = $1 OR endpoint = $2', [sessionHash(session.id), device.endpoint]);
  await put(tx, session.id, session.user, device);
}

export const dropPhone = (db, session) => db.query('DELETE FROM push_devices WHERE session_hash = $1', [sessionHash(session)]);

/** The same person signed in again in the same browser: what they switched on there goes on. */
export const movePhone = (db, from, to) => db.transaction(async (tx) => {
  const session = await findSession(tx, to, { hold: true });
  const { rows: [device] } = session ? await tx.query('DELETE FROM push_devices WHERE session_hash = $1 AND user_id = $2 RETURNING endpoint, p256dh, auth', [sessionHash(from), session.user]) : { rows: [] };
  if (device) await put(tx, to, session.user, device);
});
