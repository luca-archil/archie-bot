// The owner's yes to a change of who may use archie. The gateway only proposed it; it counts after the owner's own sign-in with Slack or Discord in
// the browser that answers: one of the last two hours, or a new one begun here for that one proposal. A link from the gateway is never enough.
import { createHash, randomBytes } from 'node:crypto';

const token = () => randomBytes(32).toString('base64url');
const hash = (t) => createHash('sha256').update(t).digest('hex');
const STATE = /^people\.(slack|discord)\.([\w-]{43})$/;
const PROOF = /^([\da-f-]{36})\.([\w-]{43})$/;
const UUID = /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/;

/** @param {{ query: Function }} db   as web */
export function createPeopleChange(db) {
  const one = async (sql, params) => (await db.query(sql, params)).rows[0] ?? null;
  const parts = (proof) => { const [, id, secret] = PROOF.exec(proof ?? '') ?? []; return UUID.test(id) ? [id, hash(secret)] : null; };
  return {
    /** Begin the sign-in. null: the proposal is over. */
    async start(proposal) {
      const secret = token();
      const owner = typeof proposal === 'string' && UUID.test(proposal) ? await one('SELECT * FROM people_start($1, $2)', [proposal, hash(secret)]) : null;
      // The service stands in the state only so that the way back knows whom to ask. Whoever that names still has to be the owner.
      return owner && { state: `people.${owner.surface}.${secret}`, surface: owner.surface, workspaceId: owner.workspace };
    },
    /** The service a state of ours belongs to, or null for any other state. */
    surfaceOf: (state) => STATE.exec(state)?.[1] ?? null,
    /** Who came back. @returns {Promise<{ proof: string } | { problem: string }>} */
    async signed(state, surface, who) {
      const secret = token();
      const r = await one('SELECT * FROM people_signed($1, $2, $3, $4, $5)', [hash(STATE.exec(state)[2]), surface, who.workspaceId, who.externalUserId, hash(secret)]);
      return r?.status === 'signed' ? { proof: `${r.proposal}.${secret}` } : { problem: r?.status === 'not_owner' ? 'wrong_account' : 'link_expired' };
    },
    /** For the owner who signed in here a moment ago, with this account: no other sign-in. session: the one that vouches; the proof ends with it. null: it takes one. @returns {Promise<string|null>} the proof */
    async signedIn(proposal, who, session) {
      const started = await this.start(proposal);
      const { proof } = started ? await this.signed(started.state, who.surface, who) : {};
      return proof && (await one('SELECT people_vouched($1, $2, $3) AS ok', [...parts(proof), hash(session)]))?.ok ? proof : null;
    },
    /** Only the list, for the owner who is signed in here, however long ago. null: it is a change, it is over, or they are not the owner. */
    look: (proposal, userId) => (typeof proposal === 'string' && UUID.test(proposal) ? one('SELECT * FROM people_look($1, $2)', [proposal, userId]) : null),
    /** The change and the list, for the page. null: over. */
    async shown(proof) {
      const p = parts(proof);
      const r = p && await one('SELECT * FROM people_shown($1, $2)', p);
      return r && { id: p[0], ...r };
    },
    /** @param {unknown} shown   the proposal the page showed: another tab may have begun another one since */
    async confirm(proof, shown) {
      const p = parts(proof);
      return !!p && shown === p[0] && (await one('SELECT people_confirm($1, $2) AS s', p))?.s === 'done';
    },
  };
}
