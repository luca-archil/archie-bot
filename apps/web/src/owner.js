// The owner's sign-in without a link (ARCHIE_SIGN_IN): Slack or Discord says who came, and only the owner this archie has on record gets in, to the
// account they already have. It makes no account and lets nobody else in: everyone else still needs a link from archie.
import { randomBytes } from 'node:crypto';

const STATE = /^signin\.(slack|discord)\.[\w-]{43}$/;

/**
 * @param {{ query: Function }} db   as web
 * @param {{ slackTeam?: string|null }} [o]   the workspace archie is in, so that Slack asks for the right one of a person's workspaces
 */
export function createOwnerSignIn(db, { slackTeam = null } = {}) {
  const owner = async (at) => (await at.query('SELECT people_owner() AS id')).rows[0].id;
  return {
    /** The random part is what counts: the browser that comes back has to hold the same in a cookie of ours. */
    start: (surface) => ({ state: `signin.${surface}.${randomBytes(32).toString('base64url')}`, surface, workspaceId: surface === 'slack' ? slackTeam ?? '' : '' }),
    /** The service a state of ours belongs to, or null for any other state. */
    surfaceOf: (state) => STATE.exec(state)?.[1] ?? null,
    /** Their user id if this chat account is the owner's own or another one of the same archie, else null. */
    async signed(surface, who) {
      const { rows: [r] } = await db.query('SELECT user_id FROM identities WHERE (surface, workspace_id, external_user_id) = ($1, $2, $3)', [surface, who.workspaceId, who.externalUserId]);
      return r && r.user_id === await owner(db) ? r.user_id : null;
    },
    /** Asked again for as long as such a session lasts. at: db, or a transaction */
    isOwner: async (user, at = db) => await owner(at) === user,
  };
}
