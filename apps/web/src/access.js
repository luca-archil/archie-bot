// Who may use archie web: one-time connect links, the OAuth round trip that proves the person is who the link was
// made for, and the short session that follows. The database sees only hashes of the random values.
import { createHash, randomBytes } from 'node:crypto';
import { SURFACES } from '@archie/core';

export const LINK_TTL_MS = 15 * 60_000;
export const STATE_TTL_MS = 10 * 60_000;
export const SESSION_TTL_MS = 2 * 60 * 60_000;

const token = () => randomBytes(32).toString('base64url');
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const hash = (t) => createHash('sha256').update(t).digest('hex');
const inMs = (ms) => new Date(Date.now() + ms).toISOString();

/**
 * A one-time link for one Slack or Discord account, for a DM to that person only: the first sign-in, or a new one.
 * The secret part comes after "#", so it reaches no server log, and opening or previewing the page doesn't use it up.
 */
export async function createConnectLink(db, { origin, surface, workspaceId = '', externalUserId }) {
  if (!SURFACES.includes(surface)) throw new TypeError(`unknown surface: ${surface}`);
  if (!externalUserId || (surface === 'slack' && !workspaceId)) throw new TypeError('a link needs the account it is for');
  await db.query("DELETE FROM connect_links WHERE expires_at < now() - interval '1 day'");
  const t = token();
  await db.query('INSERT INTO connect_links (token_hash, surface, workspace_id, external_user_id, expires_at) VALUES ($1, $2, $3, $4, $5)',
    [hash(t), surface, surface === 'discord' ? '' : workspaceId, externalUserId, inMs(LINK_TTL_MS)]);
  return `${origin}/#connect=${t}`;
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
     SELECT l.token_hash, l.surface, l.workspace_id, l.external_user_id FROM s JOIN connect_links l ON l.token_hash = s.link_hash
     WHERE s.expires_at > now() AND l.used_at IS NULL AND l.expires_at > now()`, [hash(state)]);
  const r = rows[0];
  return r ? { id: r.token_hash, surface: r.surface, workspaceId: r.workspace_id, externalUserId: r.external_user_id } : null;
}

/** Use up the link and return its user, created on first sight. One statement, so a link can't count twice. */
export async function redeemLink(db, link, displayName) {
  const { rows } = await db.query(
    `WITH link AS (UPDATE connect_links SET used_at = now() WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()
                   RETURNING surface, workspace_id, external_user_id),
          known AS (SELECT i.user_id FROM identities i JOIN link USING (surface, workspace_id, external_user_id)),
          made AS (INSERT INTO users (display_name) SELECT $2 FROM link WHERE NOT EXISTS (SELECT 1 FROM known) RETURNING id),
          ident AS (INSERT INTO identities (user_id, surface, workspace_id, external_user_id)
                    SELECT made.id, link.surface, link.workspace_id, link.external_user_id FROM made, link RETURNING user_id)
     SELECT user_id FROM known UNION ALL SELECT user_id FROM ident`, [link.id, displayName]);
  return rows[0]?.user_id ?? null;
}

export async function openSession(db, userId) {
  await db.query('DELETE FROM web_sessions WHERE expires_at < now()');
  const id = token();
  await db.query('INSERT INTO web_sessions (id_hash, user_id, expires_at) VALUES ($1, $2, $3)', [hash(id), userId, inMs(SESSION_TTL_MS)]);
  return id;
}

/** The live session with this id, or null. */
export async function findSession(db, id) {
  if (typeof id !== 'string' || !TOKEN_RE.test(id)) return null;
  const { rows } = await db.query('SELECT user_id, expires_at FROM web_sessions WHERE id_hash = $1 AND expires_at > now()', [hash(id)]);
  return rows[0] ? { id, user: rows[0].user_id, expiresAt: new Date(rows[0].expires_at).getTime() } : null;
}

export async function closeSession(db, id) {
  await db.query('DELETE FROM web_sessions WHERE id_hash = $1', [hash(id)]);
}

/** Is this still someone who may use archie? @param {(who: object) => boolean} allowed   allowList() in packages/core */
export async function isInvited(db, userId, allowed) {
  const { rows } = await db.query('SELECT surface, external_user_id FROM identities WHERE user_id = $1', [userId]);
  return rows.some((r) => allowed({ surface: r.surface, externalUserId: r.external_user_id }));
}
