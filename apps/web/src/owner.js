// The owner's sign-in without a link (ARCHIE_SIGN_IN): Slack or Discord says who came, and only the owner this archie has on record gets in, to the
// account they already have. It makes no account and lets nobody else in: everyone else still needs a link from archie.
import { randomBytes } from 'node:crypto';

const STATE = /^signin\.(slack|discord)\.[\w-]{43}$/;

/**
 * @param {{ query: Function }} db   as web
 * @param {{ slackTeam?: string|null }} [o]   the workspace archie is in, so that Slack asks for the right one of a person's workspaces
 */
export function createOwnerSignIn(db, { slackTeam = null } = {}) {
  const owner = async (at, by) => (await at.query('SELECT id, since FROM people_owner($1)', [`${by.surface}:${by.externalUserId}`])).rows[0];
  return {
    /** The random part is what counts: the browser that comes back has to hold the same in a cookie of ours. */
    start: (surface) => ({ state: `signin.${surface}.${randomBytes(32).toString('base64url')}`, surface, workspaceId: surface === 'slack' ? slackTeam ?? '' : '' }),
    /** The service a state of ours belongs to, or null for any other state. */
    surfaceOf: (state) => STATE.exec(state)?.[1] ?? null,
    /** { user, since } if this chat account is the owner's own or another one of the same archie, else null. */
    async signed(surface, who) {
      const { rows: [r] } = await db.query('SELECT user_id FROM identities WHERE (surface, workspace_id, external_user_id) = ($1, $2, $3)', [surface, who.workspaceId, who.externalUserId]);
      const now = r && await owner(db, { surface, externalUserId: who.externalUserId });
      return now && now.id === r.user_id ? { user: now.id, since: String(now.since) } : null;
    },
    /** Asked again for as long as such a session lasts: still the owner, and nothing since then ended it, also if nobody used it at the time. at: db, or a transaction */
    async isOwner({ user, by, since }, at = db) {
      const now = await owner(at, by);
      return now?.id === user && String(now.since) === since;
    },
  };
}
