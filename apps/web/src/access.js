// Who may use archie web: one-time connect links, the OAuth round trip that proves the person is who the link was
// made for, and the session that follows. The database sees only hashes of the random values.
import { createHash, randomBytes } from 'node:crypto';
import { SIGN_IN_SURFACES } from '@archie/core';

export const LINK_TTL_MS = 15 * 60_000;
export const STATE_TTL_MS = 10 * 60_000;
export const SESSION_TTL_MS = 30 * 24 * 60 * 60_000; // from the last visit: each one begins the time anew
export const FRESH_MS = 2 * 60 * 60_000; // how long after the sign-in itself it also counts for what can't be taken back
const DAY_MS = 24 * 60 * 60_000;

const token = () => randomBytes(32).toString('base64url');
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const SESSION_RE = /^stay\.[A-Za-z0-9_-]{43}$/; // an image from before 0057 looks up none of these: it would not ask what live() in server.js does
const hash = (t) => createHash('sha256').update(t).digest('hex');
/** What the database knows a session by. */
export const sessionHash = hash;
const inMs = (ms) => new Date(Date.now() + ms).toISOString();

/**
 * A one-time link for one Slack or Discord account, for a DM to that person only: the first sign-in, or a new one.
 * The secret part comes after "#", so it reaches no server log, and opening or previewing the page doesn't use it up.
 * tool: { name, was, bot }, what the page goes on to connect, as it was when it was picked (connections.js: picked), and the id of the bot it is for. No name: one they type in there.
 */
export async function createConnectLink(db, { origin, surface, workspaceId = '', externalUserId, accountSettings = false, tool = null }) {
  if (!SIGN_IN_SURFACES.includes(surface)) throw new TypeError(`unknown surface: ${surface}`);
  if (!externalUserId || (surface === 'slack' && !workspaceId)) throw new TypeError('a link needs the account it is for');
  await db.query("DELETE FROM connect_links WHERE expires_at < now() - interval '1 day'");
  const t = token();
  const { rows } = await db.query(
    `WITH known AS (
       SELECT u.deleting_at FROM identities i JOIN users u ON u.id = i.user_id
       WHERE (i.surface, i.workspace_id, i.external_user_id) = ($2, $3, $4) FOR SHARE OF u
     )
     INSERT INTO connect_links (token_hash, surface, workspace_id, external_user_id, expires_at, account_settings)
     SELECT $1, $2, $3, $4, $5, $6 WHERE NOT EXISTS (SELECT 1 FROM known WHERE deleting_at IS NOT NULL)
     RETURNING 1`, [hash(t), surface, surface === 'discord' ? '' : workspaceId, externalUserId, inMs(LINK_TTL_MS), accountSettings]);
  return rows.length ? `${origin}/#connect=${t}${tool ? `&tool=${tool.name}&was=${tool.was}&bot=${tool.bot}` : ''}` : null;
}

/**
 * The surface a link is from, for someone who is signed in to the very archie it is for: they need no other sign-in. It lets nobody in, so it
 * doesn't use the link up, and a used one still counts until its time is over.
 */
export async function linkOf(db, linkToken, userId) {
  if (typeof linkToken !== 'string' || !TOKEN_RE.test(linkToken)) return null;
  const { rows } = await db.query(`SELECT l.surface FROM connect_links l JOIN identities i USING (surface, workspace_id, external_user_id)
    WHERE l.token_hash = $1 AND l.expires_at > now() AND i.user_id = $2`, [hash(linkToken), userId]);
  return rows[0]?.surface ?? null;
}

/** Begin the OAuth round trip for a live link. null if it is unknown, used or expired. */
export async function startSignIn(db, linkToken) {
  if (typeof linkToken !== 'string' || !TOKEN_RE.test(linkToken)) return null;
  const state = token();
  await db.query('DELETE FROM oauth_states WHERE expires_at < now()');
  const { rows } = await db.query(
    `WITH link AS (SELECT token_hash, surface, workspace_id FROM connect_links WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()),
          made AS (INSERT INTO oauth_states (state_hash, link_hash, expires_at) SELECT $2, token_hash, $3 FROM link RETURNING link_hash)
     SELECT link.surface, link.workspace_id FROM link JOIN made ON made.link_hash = link.token_hash`,
    [hash(linkToken), hash(state), inMs(STATE_TTL_MS)]);
  return rows[0] ? { state, surface: rows[0].surface, workspaceId: rows[0].workspace_id } : null;
}

/** Use up a state. Returns the link it belongs to, or null. */
export async function takeState(db, state) {
  if (typeof state !== 'string' || !TOKEN_RE.test(state)) return null;
  const { rows } = await db.query(
    `WITH s AS (DELETE FROM oauth_states WHERE state_hash = $1 RETURNING link_hash, expires_at)
     SELECT l.token_hash, l.surface, l.workspace_id, l.external_user_id, l.account_settings FROM s JOIN connect_links l ON l.token_hash = s.link_hash
     WHERE s.expires_at > now() AND l.used_at IS NULL AND l.expires_at > now()
       AND NOT EXISTS (SELECT 1 FROM identities i JOIN users u ON u.id = i.user_id
         WHERE (i.surface, i.workspace_id, i.external_user_id) = (l.surface, l.workspace_id, l.external_user_id)
           AND u.deleting_at IS NOT NULL)`, [hash(state)]);
  const r = rows[0];
  return r ? { id: r.token_hash, surface: r.surface, workspaceId: r.workspace_id, externalUserId: r.external_user_id, ...(r.account_settings ? { accountSettings: true } : {}) } : null;
}

/** Use up the link and return its user, created on first sight. One statement, so a link can't count twice. */
export async function redeemLink(db, link, displayName) {
  const { rows } = await db.query(
    `WITH candidate AS (
           SELECT token_hash, surface, workspace_id, external_user_id FROM connect_links WHERE token_hash = $1
         ), known AS (
           SELECT i.user_id, u.deleting_at FROM identities i JOIN candidate USING (surface, workspace_id, external_user_id)
           JOIN users u ON u.id = i.user_id FOR SHARE OF u
         ), link AS (
           UPDATE connect_links SET used_at = now() WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()
             AND NOT EXISTS (SELECT 1 FROM known WHERE deleting_at IS NOT NULL)
           RETURNING surface, workspace_id, external_user_id
         ), made AS (
           INSERT INTO users (display_name) SELECT $2 FROM link WHERE NOT EXISTS (SELECT 1 FROM known) RETURNING id
         ), ident AS (
           INSERT INTO identities (user_id, surface, workspace_id, external_user_id)
           SELECT made.id, link.surface, link.workspace_id, link.external_user_id FROM made, link RETURNING user_id
         )
     SELECT user_id FROM known CROSS JOIN link UNION ALL SELECT user_id FROM ident`, [link.id, displayName]);
  return rows[0]?.user_id ?? null;
}

/**
 * Whose this chat account is, for someone signed in already: 'mine', 'other' (they have another one on that service), 'new' (nobody's yet, so it
 * can be added to theirs) or 'apart' (someone else's: it has its own archie).
 */
export async function accountPlace(db, account, userId) {
  const { rows: [r] } = await db.query(
    `SELECT (SELECT user_id FROM identities WHERE (surface, workspace_id, external_user_id) = ($1, $2, $3)) AS owner,
            EXISTS (SELECT 1 FROM identities WHERE user_id = $4 AND surface = $1) AS has`,
    [account.surface, account.workspaceId, account.externalUserId, userId]);
  if (r.owner === userId) return 'mine';
  if (r.has) return 'other';
  return r.owner ? 'apart' : 'new';
}

/** What the lists call this account, from its latest sign-in. */
export async function nameAccount(db, { surface, workspaceId, externalUserId }, name) {
  if (name) await db.query('UPDATE identities SET name = $4 WHERE (surface, workspace_id, external_user_id) = ($1, $2, $3) AND name IS DISTINCT FROM $4', [surface, workspaceId, externalUserId, name]);
}

// The proof that this browser signed in to the account, until the person says whether to add it. It is kept beside the
// sign-in states, but made so that a state can't pass for one, and it holds only with the same web session and name.
// The page gets this hash too and sends it back, so that an answer counts only for the account it was shown.
// name is what the question says, called what the lists will say.
const proof = (sessionId, { secret, name, called }) => hash(JSON.stringify(['add', sessionId, secret, name, called]));

/** The account has just been confirmed. link: the one it came with, or without an id the account alone. Returns what the browser keeps until the person has decided. */
export async function offerAccount(db, link, sessionId, name, called = name) {
  const offer = { secret: token(), name: name ?? '', called: called ?? '' };
  // An offer hangs on a link. Without one it gets its own, which nobody has the secret of.
  const id = link.id ?? hash(token());
  if (!link.id) await db.query('INSERT INTO connect_links (token_hash, surface, workspace_id, external_user_id, expires_at) VALUES ($1, $2, $3, $4, $5)', [id, link.surface, link.workspaceId, link.externalUserId, inMs(STATE_TTL_MS)]);
  await db.query('INSERT INTO oauth_states (state_hash, link_hash, expires_at) VALUES ($1, $2, $3)', [proof(sessionId, offer), id, inMs(STATE_TTL_MS)]);
  return offer;
}

/** The account that waits to be added, or null. @returns {Promise<{ id: string, surface: string, workspaceId: string, externalUserId: string } | null>} */
export async function offeredAccount(db, sessionId, offer) {
  const id = proof(sessionId, offer);
  const { rows: [r] } = await db.query(
    `SELECT l.surface, l.workspace_id, l.external_user_id FROM oauth_states p JOIN connect_links l ON l.token_hash = p.link_hash
     WHERE p.state_hash = $1 AND p.expires_at > now() AND l.used_at IS NULL AND l.expires_at > now()`, [id]);
  return r ? { id, surface: r.surface, workspaceId: r.workspace_id, externalUserId: r.external_user_id } : null;
}

/**
 * Add the account to the signed-in person's archie. One statement, because this connection is shared. It takes the
 * session and the proof before anything else, so once a logout or a no is done this can't add anything, and the other
 * way around. One account per service is up to the index: a second one at the same moment undoes the whole statement.
 */
export async function addAccount(db, sessionId, id, name = null) {
  try {
    const { rows } = await db.query(
      `WITH owner AS (
             SELECT u.id FROM users u WHERE u.id = (SELECT user_id FROM web_sessions WHERE id_hash = $2) AND u.deleting_at IS NULL FOR SHARE
           ), session AS (
             SELECT s.user_id FROM web_sessions s JOIN owner ON owner.id = s.user_id WHERE s.id_hash = $2 AND s.expires_at > now() FOR SHARE OF s
           ), proof AS (
             DELETE FROM oauth_states p USING session WHERE p.state_hash = $1 AND p.expires_at > now() RETURNING p.link_hash, session.user_id
           ), link AS (
             UPDATE connect_links l SET used_at = now() FROM proof
             WHERE l.token_hash = proof.link_hash AND l.used_at IS NULL AND l.expires_at > now()
             RETURNING proof.user_id, l.surface, l.workspace_id, l.external_user_id
           )
       INSERT INTO identities (user_id, surface, workspace_id, external_user_id, name) SELECT link.*, $3 FROM link RETURNING user_id`, [id, hash(sessionId), name || null]);
    return rows.length > 0;
  } catch (err) {
    if (err.code === '23505') return false; // the account, or the place for one, was taken meanwhile
    throw err;
  }
}

/**
 * Take an account that has an empty archie of its own over to the one signed in here (account_move in packages/db). db is a transaction that has the session.
 * go: false only asks. @returns {Promise<'can'|'done'|'not_empty'|'owner_account'|'over'|'sign_in_again'>}
 */
export async function moveAccount(db, session, { surface, workspaceId, externalUserId }, { go = false, name = null } = {}) {
  return (await db.query('SELECT account_move($1, $2, $3, $4, $5, $6) AS s', [hash(session), surface, workspaceId, externalUserId, name || null, go])).rows[0].s;
}

/** db: a transaction that has the session. @returns {Promise<'done'|'over'|'owner_account'|'last_account'|'sign_in_again'>} */
export async function disconnectAccount(db, session, { surface, workspaceId, id }) {
  return (await db.query('SELECT account_disconnect($1, $2, $3, $4) AS s', [hash(session), surface, workspaceId, id])).rows[0].s;
}

/** @returns {Promise<boolean>} false when there was nothing to drop: it was added already, or it is too late */
export async function dropOffer(db, id) {
  return (await db.query('DELETE FROM oauth_states WHERE state_hash = $1 RETURNING 1', [id])).rows.length > 0;
}

/**
 * by: the chat account that signed in, { surface, externalUserId }. The session lasts only while that one belongs to this person and may use archie.
 * withoutLink: the owner's, by ARCHIE_SIGN_IN, or one that came from such a session. It ends when that is switched off (closeWithoutLink).
 */
export async function openSession(db, userId, by = null, { withoutLink = false } = {}) {
  await db.query('DELETE FROM web_sessions WHERE expires_at < now()');
  const id = `stay.${token()}`;
  const { rows } = await db.query(
    `INSERT INTO web_sessions (id_hash, user_id, expires_at, opened_by, without_link)
     SELECT $1, u.id, $3, $4, $5 FROM users u WHERE u.id = $2 AND u.deleting_at IS NULL FOR SHARE OF u RETURNING 1`,
    [hash(id), userId, inMs(SESSION_TTL_MS), by && `${by.surface}:${by.externalUserId}`, withoutLink]);
  return rows.length ? id : null;
}

const SESSION = 's.user_id, s.expires_at, s.opened_by, s.created_at, s.without_link';
const LIVE = 's.id_hash = $1 AND web_session_lives(s.id_hash)';

/** The live session with this id, or null. hold: db is a transaction, and until it ends neither a sign-out nor the account's deletion gets in. */
export async function findSession(db, id, { hold = false } = {}) {
  if (typeof id !== 'string' || !SESSION_RE.test(id)) return null;
  // Held in the same order as addAccount and a deletion take them: the user first.
  const { rows } = await db.query(hold ? `WITH owner AS (
        SELECT u.id FROM users u WHERE u.id = (SELECT user_id FROM web_sessions WHERE id_hash = $1) AND u.deleting_at IS NULL FOR SHARE
      ) SELECT ${SESSION} FROM web_sessions s JOIN owner ON owner.id = s.user_id WHERE ${LIVE} FOR SHARE OF s`
    : `SELECT ${SESSION} FROM web_sessions s JOIN users u ON u.id = s.user_id WHERE ${LIVE} AND u.deleting_at IS NULL`, [hash(id)]);
  if (!rows[0]) return null;
  const [surface, externalUserId] = rows[0].opened_by?.split(':') ?? [];
  const expiresAt = new Date(rows[0].expires_at).getTime();
  if (expiresAt <= Date.now()) return null; // now() above is when the transaction began, and it may have waited since
  return { id, user: rows[0].user_id, expiresAt, by: surface ? { surface, externalUserId } : null, withoutLink: rows[0].without_link, fresh: Date.now() - new Date(rows[0].created_at) < FRESH_MS };
}

/** A visit begins the 30 days anew, written down once a day. fresh stays what it was: that is about the sign-in. @returns {Promise<boolean>} whether it did */
export async function renewSession(db, { id, expiresAt }) {
  if (expiresAt - Date.now() > SESSION_TTL_MS - DAY_MS) return false;
  return (await db.query('UPDATE web_sessions SET expires_at = $2 WHERE id_hash = $1 AND expires_at > now() RETURNING 1', [hash(id), inMs(SESSION_TTL_MS)])).rows.length > 0;
}

export async function closeSession(db, id) {
  await db.query('DELETE FROM web_sessions WHERE id_hash = $1', [hash(id)]);
}

/** Every sign-in without a link, once ARCHIE_SIGN_IN is off: switching it on again must not bring them back. */
export async function closeWithoutLink(db) {
  await db.query('DELETE FROM web_sessions WHERE without_link');
}

/** Every browser this person is signed in with, also one they lost. */
export async function closeSessions(db, userId) {
  await db.query('DELETE FROM web_sessions WHERE user_id = $1', [userId]);
}

/** Is this still someone who may use archie? db may be a transaction: then the answer holds until it ends. @param {(who: object, db: object) => boolean|Promise<boolean>} allowed   allowList() in packages/core */
export async function isInvited(db, userId, allowed) {
  const { rows } = await db.query('SELECT surface, external_user_id FROM identities WHERE user_id = $1', [userId]);
  for (const r of rows) if (await allowed({ surface: r.surface, externalUserId: r.external_user_id }, db)) return true;
  return false;
}

/** Is this chat account one of this person's now? What waited to be sent may be for one they have disconnected since. */
export async function isTheirs(db, userId, { surface, workspaceId = null, externalUserId }) {
  return (await db.query('SELECT 1 FROM identities WHERE (user_id, surface, external_user_id) = ($1, $2, $3) AND ($4::text IS NULL OR workspace_id = $4)', [userId, surface, externalUserId, workspaceId])).rows.length > 0;
}
