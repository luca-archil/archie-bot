// What a signed-in person can do here: get their machine, sign it in to Claude (or add an API key), check that it
// works, and make a first bot. One step at a time per user.
//
// Hard gate (plan step 4): a real Claude login or key may be used only in a sandbox made from the image that passed the
// gate. Otherwise signIn, check and setKey are refused. The provisioner checks the user's own sandbox again.

export const MAX_BOTS = 3; // free plan
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/; // as in the bots table
const JOB_MAX = 4000;
const API_KEY_RE = /^sk-ant-api\d{2}-[A-Za-z0-9_-]{20,200}$/;
const CHECK_EVERY_MS = 10_000; // each check is a real request on the user's plan

export const TEMPLATES = Object.freeze({
  notes: { title: 'Notes and lists', job: 'Keep track of what I tell you: notes, lists and things to remember. When I ask, give me back what matters, short. If something I said has changed since, tell me what changed.' },
  research: { title: 'Research helper', job: 'When I ask a question, look into it properly and answer in a few sentences, with where each fact comes from. Say what you could not confirm. Remember what I have asked before so you can build on it.' },
  writing: { title: 'Writing partner', job: 'Help me write and edit messages, posts and documents. Learn how I like to write from my corrections and keep to it. Suggest the shorter version when there is one.' },
});

/** A refusal the page explains. Only its fixed code leaves the server. */
export class Refused extends Error {
  constructor(code) { super(code); this.code = code; }
}

/**
 * @param {object} o
 * @param {object} o.db
 * @param {ReturnType<import('@archie/provision').createProvisioner>|null} o.provisioner  null: not configured yet
 * @param {ReturnType<import('./vault.js').openVault>|null} o.vault                        null: own API keys are off
 * @param {(event: string, fields?: Record<string, string>) => void} [o.log]
 */
export function createOnboarding({ db, provisioner, vault, log = () => {} }) {
  const gatePassed = !!provisioner?.approved;
  const busy = new Map(); // user id → what is going on
  const machineFailed = new Set();
  const checkedAt = new Map();

  async function only(userId, what, fn) {
    if (busy.has(userId)) throw new Refused('busy');
    busy.set(userId, what);
    try {
      return await fn();
    } catch (err) {
      if (!(err instanceof Refused)) log(`${what} failed`, { user: userId, error: err.name });
      throw err;
    } finally {
      busy.delete(userId);
    }
  }
  const one = async (sql, params) => (await db.query(sql, params)).rows[0];
  const userRow = (id) => one('SELECT display_name, sandbox_id, sandbox_image_id, claude_auth, claude_signed_in, claude_checked_at FROM users WHERE id = $1', [id]);
  const keyRef = (userId) => `anthropic/${userId}`;
  /** The user's own key, also while its removal isn't confirmed (status 'revoked'). */
  const keyRow = (userId) => one("SELECT secret_ref, status FROM connections WHERE user_id = $1 AND provider = 'anthropic'", [userId]);

  async function needMachine(userId) {
    if (!provisioner) throw new Refused('not_configured');
    if (!(await userRow(userId))?.sandbox_id || machineFailed.has(userId)) throw new Refused('no_machine');
  }
  async function needGate(userId) {
    if (!gatePassed) throw new Refused('gate_closed');
    await needMachine(userId);
    if ((await userRow(userId)).sandbox_image_id !== provisioner.imageId) throw new Refused('old_machine');
    // A key whose removal broke off may still be added at egress. Finish that first; if it fails, nothing is sent.
    if ((await keyRow(userId))?.status === 'revoked') await dropKey(userId);
  }

  /** Claude answered this account. Being too busy to answer proves nothing about it. */
  const works = (r) => r.ok || r.reason === 'usage_limit';
  const forget = (userId) => db.query('UPDATE users SET claude_auth = NULL, claude_signed_in = false, claude_checked_at = NULL WHERE id = $1', [userId]);

  /** Ask Claude for one word and keep only "works: yes or no" and when. */
  async function look(userId) {
    checkedAt.set(userId, Date.now());
    const auth = await keyRow(userId) ? 'api_key' : 'plan';
    const r = await provisioner.checkClaude(userId);
    // Out of quota still means the sign-in is good. Too busy, or no usable answer, says nothing about it.
    if (!['busy', 'error'].includes(r.reason)) {
      await db.query('UPDATE users SET claude_auth = $2, claude_signed_in = $3, claude_checked_at = now() WHERE id = $1',
        [userId, auth, works(r)]);
    }
    return r;
  }
  async function dropKey(userId) {
    await db.query("UPDATE connections SET status = 'revoked' WHERE user_id = $1 AND provider = 'anthropic'", [userId]);
    await forget(userId);
    await vault?.delete(keyRef(userId)); // also when saving it broke off before there was a row
    await provisioner.applyClaudeKey(userId);
    // Last: until the machine's policy is known to be without the key, the page keeps offering to remove it, and
    // claudeKeyFrom() keeps Claude from being used there.
    await db.query("DELETE FROM connections WHERE user_id = $1 AND provider = 'anthropic'", [userId]);
  }

  return {
    async state(userId) {
      const u = await userRow(userId);
      const { rows } = await db.query('SELECT name, ready_at IS NOT NULL AS ready FROM bots WHERE user_id = $1 AND deleted_at IS NULL ORDER BY created_at, id', [userId]);
      const doing = busy.get(userId) ?? null;
      return {
        name: u.display_name,
        busy: doing,
        machine: doing === 'machine' ? 'starting' : machineFailed.has(userId) ? 'failed' : !u.sandbox_id ? 'none'
          : gatePassed && u.sandbox_image_id !== provisioner.imageId ? 'old' : 'ready',
        signInOpen: gatePassed,
        ownKeyOpen: gatePassed && !!vault,
        claude: { auth: await keyRow(userId) ? 'api_key' : u.claude_auth, signedIn: u.claude_signed_in, checkedAt: u.claude_checked_at },
        bots: rows,
        maxBots: MAX_BOTS,
        templates: Object.entries(TEMPLATES).map(([id, t]) => ({ id, ...t })),
      };
    },

    /** Start making the user's disks and sandbox (about a minute); state() says how it goes. Safe to call again. */
    startMachine(userId) {
      if (!provisioner) throw new Refused('not_configured');
      if (busy.has(userId)) throw new Refused('busy');
      return only(userId, 'machine', async () => {
        machineFailed.delete(userId);
        try {
          await provisioner.provisionUser(userId);
        } catch (err) {
          machineFailed.add(userId);
          throw err;
        }
      });
    },

    /**
     * Put the person in front of Claude Code's own sign-in. `attach(open)` gets a function that opens it and resolves
     * when its part is over. What passes through is not looked at here.
     */
    signIn: (userId, options, attach) => only(userId, 'sign-in', async () => {
      await needGate(userId);
      if (await keyRow(userId)) throw new Refused('key_in_use');
      const term = await provisioner.openLogin(userId, options);
      attach(term);
      const { exitCode, unresolved } = await term.done;
      if (unresolved) throw new Error('the sign-in could not be confirmed over');
      return { exitCode };
    }),

    check: (userId) => only(userId, 'check', async () => {
      await needGate(userId);
      if (Date.now() - (checkedAt.get(userId) ?? 0) < CHECK_EVERY_MS) throw new Refused('too_soon');
      return look(userId);
    }),

    /** Use the person's own Anthropic API key instead of a Claude plan. Kept only if Anthropic accepts it. */
    setKey: (userId, key) => only(userId, 'key', async () => {
      await needGate(userId);
      if (!vault) throw new Refused('not_configured');
      // A plan's login token is not ours to hold: plans sign in through Claude Code only.
      if (typeof key !== 'string' || /^sk-ant-o/.test(key.trim())) throw new Refused('not_an_api_key');
      if (!API_KEY_RE.test(key.trim())) throw new Refused('bad_key');
      const ref = keyRef(userId);
      await forget(userId);
      await vault.set(ref, key.trim());
      try {
        await db.query(`INSERT INTO connections (user_id, provider, secret_ref) VALUES ($1, 'anthropic', $2)
          ON CONFLICT (user_id, provider) DO UPDATE SET secret_ref = excluded.secret_ref, status = 'active'`, [userId, ref]);
        await provisioner.applyClaudeKey(userId);
        const r = await look(userId);
        if (works(r)) return r;
        await dropKey(userId);
        return ['busy', 'error'].includes(r.reason) ? { ...r, reason: 'key_unchecked' } : r;
      } catch (err) {
        await dropKey(userId).catch((e) => log('key removal failed', { user: userId, error: e.name }));
        throw err;
      }
    }),

    removeKey: (userId) => only(userId, 'key', async () => {
      await needMachine(userId);
      if (!vault) throw new Refused('not_configured');
      await dropKey(userId);
    }),

    /** Make a bot from a template or a described job. Calling it again with the name finishes one that broke off. */
    createBot: (userId, { name, template, job }) => only(userId, 'bot', async () => {
      await needMachine(userId);
      if (typeof name !== 'string' || !NAME_RE.test(name)) throw new Refused('bad_name');
      const text = (typeof job === 'string' && job.trim()) || (Object.hasOwn(TEMPLATES, String(template)) ? TEMPLATES[template].job : '');
      if (!text || text.length > JOB_MAX) throw new Refused('bad_job');
      let bot = await one('SELECT id, ready_at FROM bots WHERE user_id = $1 AND name = $2 AND deleted_at IS NULL', [userId, name]);
      if (bot?.ready_at) throw new Refused('name_taken');
      if (bot) await db.query('UPDATE bots SET job = $2 WHERE id = $1', [bot.id, text]);
      else {
        bot = await one(`INSERT INTO bots (user_id, name, job) SELECT $1, $2, $3
          WHERE (SELECT count(*) FROM bots WHERE user_id = $1 AND deleted_at IS NULL) < $4 RETURNING id`, [userId, name, text, MAX_BOTS]);
        if (!bot) throw new Refused('too_many_bots');
      }
      await provisioner.addBot(userId, bot.id, { agents: `# ${name}\n\n${text}\n` });
      await db.query('UPDATE bots SET ready_at = now() WHERE id = $1', [bot.id]);
    }),
  };
}

/** What the provisioner asks for a user's own key: createProvisioner({ claudeKey: claudeKeyFrom({ db, vault }) }). */
export const claudeKeyFrom = ({ db, vault }) => async (userId, { forPolicy = false } = {}) => {
  const { rows } = await db.query("SELECT secret_ref, status FROM connections WHERE user_id = $1 AND provider = 'anthropic'", [userId]);
  if (!rows[0]) return null;
  if (rows[0].status !== 'active') {
    if (forPolicy) return null;
    throw new Error("the user's own API key is still being removed from their sandbox");
  }
  const key = await vault?.get(rows[0].secret_ref);
  // Never fall back to the user's plan when they chose a key.
  if (!key) throw new Error("the user's own API key can't be read from the vault");
  return key;
};
