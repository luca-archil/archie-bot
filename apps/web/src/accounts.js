// A person's chat accounts: one archie account has their Slack and their Discord. Another one is added by signing in to it here, never by typing an
// id, and can be taken off again. The same sign-in, with an account they have already, is how somebody signed in for weeks shows it is still them.
import { randomBytes } from 'node:crypto';

const STATE = /^account\.(slack|discord)\.[\w-]{43}$/;

/**
 * @param {{ query: Function }} db   as web
 * @param {{ slackTeam?: string|null, people?: boolean }} [o]   slackTeam: the workspace archie is in. people: the list of people is in the database, which knows whose archie this is
 */
export function createAccounts(db, { slackTeam = null, people = false } = {}) {
  return {
    /** The random part is what counts: the browser that comes back has to hold the same in a cookie of ours. */
    start: (surface) => ({ state: `account.${surface}.${randomBytes(32).toString('base64url')}`, surface, workspaceId: surface === 'slack' ? slackTeam ?? '' : '' }),
    /** The service a state of ours belongs to, or null for any other state. */
    surfaceOf: (state) => STATE.exec(state)?.[1] ?? null,
    /** archie is in one Slack workspace: an account in another could never write to it. */
    reachable: (surface, who) => surface !== 'slack' || !slackTeam || who.workspaceId === slackTeam,
    /** Of these services: where they could add an account, and where they have one to sign in with again. */
    async waysIn(userId, surfaces) {
      const { rows } = await db.query('SELECT surface FROM identities WHERE user_id = $1', [userId]);
      const has = (s) => rows.some((r) => r.surface === s);
      return { add: surfaces.filter((s) => !has(s)), again: surfaces.filter(has) };
    },
    /** The owner's account on record (surface:id), which can't be taken off here: archie starts with it. null for everybody else. */
    recorded: async (userId) => (people ? (await db.query('SELECT people_recorded($1) AS p', [userId])).rows[0].p : null),
    /** at: a transaction that has the session. @returns {Promise<'done'|'over'|'owner_account'|'last_account'>} */
    disconnect: async (at, userId, { surface, workspaceId, id }) => (await at.query('SELECT account_disconnect($1, $2, $3, $4) AS s', [userId, surface, workspaceId, id])).rows[0].s,
  };
}
