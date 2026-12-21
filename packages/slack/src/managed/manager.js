// The manager: the one program that calls Slack's app-management API. It takes one approved, unspent intent at a time, records
// the checkpoint in the database (which spends the approval) BEFORE any Slack call, makes the call, and records what happened.
// A call whose result is lost is never repeated: a create goes to create_unknown and is settled only by a lookup.
import { BOT_SCOPES, openArtifact } from './manifest.js';
import { consumeState, StateError } from './oauth-state.js';

const NAME = /^[a-z_]{1,64}$/;
const NEXT = `SELECT a.id AS approval_id, a.approver_slack_user_id, i.id AS intent_id, i.action, i.artifact, i.manifest_digest, i.icon_digest,
    c.id AS child_id, c.state, c.generation, c.app_id, c.route_id, c.manifest_digest AS child_manifest_digest
  FROM slack_managed_approvals a
  JOIN slack_managed_intents i ON i.id = a.intent_id
  JOIN slack_managed_children c ON c.id = a.child_id
  WHERE NOT EXISTS (SELECT 1 FROM slack_managed_consumptions k WHERE k.approval_id = a.id)
    AND a.expires_at > now() AND c.environment = $1 AND c.workspace_id = $2 AND c.manager_app_id = $3
    AND c.pending_op IS NULL AND c.generation = a.generation AND c.state <> 'retired'
    AND (c.fenced_at IS NULL OR i.action = 'retire')
    AND a.id <> ALL ($4::uuid[]) AND ($5::text IS NULL OR a.child_id = $5::uuid)
    AND ($6::text IS NULL OR i.action = $6)
    AND ($7::boolean OR NOT (i.action = 'request_install' AND c.state = 'verifying_install'))
  ORDER BY a.created_at, a.id LIMIT 1`;

/**
 * @param {object} o
 * @param {{ query: Function }} o.db  the manager's own database login
 * @param {object} o.admin  createAdminClient(...), or the fake's `admin`
 * @param {{ now(): number }} [o.clock]
 * @param {(line: string) => void} [o.log]  never given a token, a secret or a manifest
 * @param {'dev'|'prod'} o.environment  @param {string} o.workspaceId  @param {string} o.managerAppId
 * @param {(o: { childId: string, appId: string, credentials: object }) => Promise<void>} [o.storeCredentials]  required to create: where a new app's secrets go
 * @param {(o: { childId: string, appId: string, botUserId: string, botToken: string, scopes: string[] }) => Promise<void>} [o.storeInstall]  required to activate
 * @param {(childId: string) => Promise<string|null>} [o.botToken]  to uninstall; without it a retire stops before that step
 * @param {(childId: string) => Promise<{ clientId: string, clientSecret: string, redirectUri?: string }|null>} [o.credentials]  the child's own app credentials, to exchange an install code
 * @param {number} [o.leaseSeconds]  how long a started operation may stay pending before recover() treats its owner as gone
 */
export function createManager({ db, admin, clock = Date, log = () => {}, environment, workspaceId, managerAppId, storeCredentials, storeInstall, botToken, credentials, leaseSeconds = 300 }) {
  const skipped = new Set(); // approvals that cannot be used (a changed artifact): not tried again by this process
  const receipt = (e) => ({ observed_at: new Date(clock.now()).toISOString(), ...(e?.code && NAME.test(e.code) ? { error_code: e.code } : {}) });
  const one = async (sql, params) => (await db.query(sql, params)).rows[0];
  const finish = (begin, row, to, outcome, appId, rcpt) => db.query('SELECT slack_managed_finish($1, $2, $3, $4, $5, $6, $7::jsonb)',
    [begin, row.state, row.generation, outcome, to, appId ?? null, JSON.stringify(rcpt ?? receipt())]);
  const abandon = (begin) => db.query('SELECT slack_managed_abandon($1)', [begin]);
  // The checkpoint is made for the state the row was read in; if the child moved since, nothing is spent.
  const beginAt = async (row) => (await one('SELECT slack_managed_begin_at($1, $2, $3, $4) AS id', [row.approval_id, row.state, row.generation, row.app_id ?? null])).id;
  const stateOf = async (childId) => (await one('SELECT state FROM slack_managed_children WHERE id = $1', [childId]))?.state;

  async function icon(row) {
    if (!row.icon_digest) return undefined;
    const r = await one('SELECT png FROM slack_managed_icons WHERE digest = $1', [row.icon_digest]);
    return r ? new Uint8Array(r.png) : null;
  }

  // One step of an approved intent, after the checkpoint. Returns what to record, or throws an admin error.
  async function perform(row, art, png) {
    const { action } = row;
    if (action === 'create') {
      await admin.validateManifest({ manifest: art.manifest }).catch((e) => { e.beforeSend = true; throw e; });
      if (png && !admin.canSetIcon) throw Object.assign(new Error('the approved icon cannot be applied'), { beforeSend: true, code: 'icon_unsupported' });
      const made = await admin.createApp({ manifest: art.manifest });
      // Slack has now made the app. Whatever happens next, its id is kept: a store failure still leaves a child that can be retired.
      try {
        if (!storeCredentials) throw new Error('no place for the new app\'s secrets');
        await storeCredentials({ childId: row.child_id, appId: made.appId, credentials: made.credentials });
      } catch (e) {
        throw Object.assign(new Error('the new app\'s secrets could not be stored'), { createdAppId: made.appId, code: 'credentials_not_stored', cause: e });
      }
      let note;
      if (png) { try { await admin.setIcon({ appId: made.appId, png }); } catch (e) { note = { code: 'icon_not_applied' }; log(`manager: icon of ${made.appId} not applied`); void e; } }
      return { to: 'awaiting_install_approval', outcome: 'created', appId: made.appId, ...(note ? { receiptError: note } : {}) };
    }
    if (action === 'update') {
      if (png && !admin.canSetIcon) throw Object.assign(new Error('the approved icon cannot be applied'), { beforeSend: true, code: 'icon_unsupported' });
      await admin.updateApp({ appId: row.app_id, manifest: art.manifest });
      // The manifest write is recorded as done even if the icon is not: the registered manifest must match what Slack now holds.
      let note;
      if (png) { try { await admin.setIcon({ appId: row.app_id, png }); } catch { note = { code: 'icon_not_applied' }; log(`manager: icon of ${row.app_id} not applied`); } }
      return { to: row.state, outcome: 'updated', appId: row.app_id, ...(note ? { receiptError: note } : {}) };
    }
    if (action === 'request_install') {
      // Nothing is sent to Slack: the install happens in the admin's browser. The state moves so the link can be shown.
      return { to: 'verifying_install', outcome: 'unknown', appId: null, noCall: true };
    }
    // retire: one step per approval, by the state the child is in
    switch (row.state) {
      case 'creating': return { to: 'retired', outcome: 'proven_absent', appId: null, noCall: true };
      case 'awaiting_install_approval': {
        // A link that was ever shown may have led to an install whose callback never came: that has to be proven gone, not assumed.
        const shown = await one('SELECT 1 AS x FROM slack_managed_install_links WHERE child_id = $1', [row.child_id]);
        return { to: shown ? 'uninstall_pending' : 'delete_pending', outcome: 'failed_before_send', appId: null, noCall: true };
      }
      case 'verifying_install': case 'active': return { to: 'disabled', outcome: 'failed_before_send', appId: null, noCall: true };
      case 'disabled': return { to: 'uninstall_pending', outcome: 'failed_before_send', appId: null, noCall: true };
      case 'uninstall_pending': {
        const token = botToken ? await botToken(row.child_id) : null;
        if (!token) throw Object.assign(new Error('no token to uninstall with'), { beforeSend: true, code: 'no_token' });
        // Only Slack's own word that the token is revoked ends the installation; a token that is merely rejected proves nothing,
        // so any other answer leaves the child where it is.
        await admin.revoke({ token });
        return { to: 'delete_pending', outcome: 'uninstalled', appId: row.app_id };
      }
      case 'delete_pending':
        try { await admin.deleteApp({ appId: row.app_id }); } catch (e) {
          if (e.refused && e.code === 'app_not_found') return { to: 'retired', outcome: 'proven_absent', appId: null };
          throw e;
        }
        return { to: 'retired', outcome: 'deleted', appId: row.app_id };
      default: throw Object.assign(new Error('nothing to retire from here'), { beforeSend: true, code: 'bad_state' });
    }
  }

  async function runOnce({ childId = null, action = null } = {}) {
    const row = await one(NEXT, [environment, workspaceId, managerAppId, [...skipped], childId, action, false]);
    if (!row) return { handled: 0, outcome: null };
    const out = (result, state, reason) => ({ handled: 1, outcome: { intentId: row.intent_id, childId: row.child_id, action: row.action, result, state, ...(reason ? { reason } : {}) } });
    // The approved text and icon must still be the ones the digests name, before anything is spent or sent.
    let art; let png;
    try {
      png = await icon(row);
      if (png === null) throw new Error('the icon is missing');
      art = openArtifact({ artifact: row.artifact, manifest_digest: row.manifest_digest, icon_digest: row.icon_digest }, png);
    } catch {
      skipped.add(row.approval_id);
      log(`manager: refused intent ${row.intent_id}: digest_mismatch`);
      return out('refused', row.state, 'digest_mismatch');
    }
    let begin;
    try { begin = await beginAt(row); } catch {
      skipped.add(row.approval_id); // spent by another process, expired, or no longer fits the child
      log(`manager: could not begin intent ${row.intent_id}`);
      return { handled: 0, outcome: null };
    }
    let done;
    try {
      done = await perform(row, art, png);
    } catch (e) {
      if (e.beforeSend) { // nothing was sent: the child stays where it was, and the approval is spent
        await settle(() => finish(begin, row, row.state, 'failed_before_send', null, receipt(e)), begin);
        return out('refused', await stateOf(row.child_id), e.code);
      }
      if (e.createdAppId) { // Slack made the app but its secrets are not kept: the id is recorded, the child can only be retired
        await abandon(begin);
        await db.query('SELECT slack_managed_reconcile($1, $2, $3, $4::jsonb)', [row.child_id, 'proven_present', e.createdAppId, JSON.stringify(receipt(e))]);
        log(`manager: app ${e.createdAppId} was created but its secrets were not stored`);
        return out('unknown', await stateOf(row.child_id), e.code);
      }
      if (e.refused) {
        await settle(() => finish(begin, row, row.action === 'create' ? 'create_unknown' : row.state, 'refused', null, receipt(e)), begin);
        return out('refused', await stateOf(row.child_id), e.code);
      }
      // may have happened, or our own failure after it did: never repeated
      await abandon(begin);
      log(`manager: intent ${row.intent_id} outcome unknown`);
      return out('unknown', await stateOf(row.child_id), e.code);
    }
    // What Slack did is known. Recording it must not be mistaken for a failure to send, so a failed record is abandoned, not retried.
    await settle(() => finish(begin, row, done.to, done.outcome, done.appId, receipt(done.receiptError)), begin);
    if (done.to === 'retired') {
      // The slot is freed in a second write; if that fails recover() frees it, and the child stays retired meanwhile.
      try { await db.query('SELECT slack_managed_release_slot($1)', [row.child_id]); } catch { log(`manager: slot of ${row.child_id} not yet released`); }
    }
    return out('done', done.to);
  }

  // Run a write that records an outcome; if it cannot be recorded, the pending operation is abandoned (nothing is sent again).
  async function settle(write, begin) {
    try { await write(); } catch (e) {
      try { await abandon(begin); } catch { /* it was no longer pending: nothing to abandon */ }
      log('manager: an outcome could not be recorded');
      throw e;
    }
  }

  /**
   * After a crash: an operation that was started and never finished has no owner. Past its lease it is abandoned (a create goes
   * to create_unknown, anything else stays where it was); nothing is sent again, and a lookup settles a create. Also frees the
   * slot of any retired child whose release did not land.
   */
  async function recover() {
    const stale = await db.query(`SELECT c.id AS child_id, c.pending_op FROM slack_managed_children c JOIN slack_managed_executions e ON e.id = c.pending_op
      WHERE c.pending_op IS NOT NULL AND c.environment = $1 AND c.workspace_id = $2 AND c.manager_app_id = $3 AND e.created_at < now() - make_interval(secs => $4)`,
    [environment, workspaceId, managerAppId, leaseSeconds]);
    let abandoned = 0; let released = 0;
    for (const r of stale.rows) {
      try { await abandon(r.pending_op); abandoned++; log(`manager: abandoned a stale operation of ${r.child_id}`); } catch { /* settled by someone else meanwhile */ }
    }
    const open = await db.query(`SELECT c.id FROM slack_managed_children c JOIN slack_managed_slots s ON s.child_id = c.id
      WHERE c.state = 'retired' AND s.released_at IS NULL AND c.environment = $1 AND c.workspace_id = $2 AND c.manager_app_id = $3`, [environment, workspaceId, managerAppId]);
    for (const r of open.rows) {
      try { await db.query('SELECT slack_managed_release_slot($1)', [r.id]); released++; } catch { log(`manager: slot of ${r.id} still held`); }
    }
    return { abandoned, released };
  }

  /** For a child in create_unknown: look the app up by its route. Only a proof settles it; anything else leaves it. Never sends a create. */
  async function reconcile(childId) {
    const c = await one('SELECT state, route_id FROM slack_managed_children WHERE id = $1 AND environment = $2 AND workspace_id = $3 AND manager_app_id = $4', [childId, environment, workspaceId, managerAppId]);
    if (!c || c.state !== 'create_unknown') return 'still_unknown';
    let found;
    try { found = await admin.findApp({ routeId: c.route_id }); } catch { return 'still_unknown'; }
    const call = (outcome, appId) => db.query('SELECT slack_managed_reconcile($1, $2, $3, $4::jsonb)', [childId, outcome, appId, JSON.stringify(receipt())]);
    if (found?.found === true && typeof found.appId === 'string') { await call('proven_present', found.appId); return 'found'; }
    if (found?.found === false) { await call('proven_absent', null); await db.query('SELECT slack_managed_release_slot($1)', [childId]); return 'absent'; }
    return 'still_unknown';
  }

  /**
   * An install callback: is it exactly the install that was approved? The approval and the one-use state are spent and the
   * checkpoint is written BEFORE the code is exchanged; the child's own credentials come from `credentials`. Nothing is activated
   * unless every check passes, and a token Slack issued for an install that is not accepted is revoked on the spot.
   * Needs an approved, unspent request_install for the child (the second one: the first moved it to verifying_install) for the
   * exact manifest the child has registered. Returns { ok: true, state } or { ok: false, reason }.
   */
  async function verifyInstall({ childId, state, code }) {
    const fail = (reason) => ({ ok: false, reason });
    const row = await one(NEXT, [environment, workspaceId, managerAppId, [...skipped], childId, 'request_install', true]);
    if (!row || row.state !== 'verifying_install') return fail('not_approved');
    if (row.manifest_digest !== row.child_manifest_digest) return fail('wrong_manifest');
    let consumed;
    try { consumed = await consumeState({ db, state }); } catch (e) { if (e instanceof StateError) return fail(e.reason); throw e; }
    if (consumed.childId !== childId) return fail('wrong_app');
    const creds = credentials ? await credentials(childId) : null;
    if (!creds || typeof code !== 'string' || !code) return fail('no_credentials');
    if (!storeInstall) throw new Error('no place for the install\'s token');
    let begin;
    try { begin = await beginAt(row); } catch { return fail('not_approved'); }
    let oauth = null;
    const refuse = async (reason) => { // the attempt is recorded as refused; a token we were given is revoked, never kept
      if (oauth?.botToken) { try { await admin.revoke({ token: oauth.botToken }); } catch { log(`manager: a refused install's token of ${childId} could not be revoked`); } }
      await settle(() => finish(begin, row, row.state, 'refused', null, receipt({ code: reason })), begin);
      return fail(reason);
    };
    try {
      oauth = await admin.exchangeCode({ clientId: creds.clientId, clientSecret: creds.clientSecret, code, redirectUri: creds.redirectUri });
    } catch (e) {
      if (e.refused) return refuse(e.code ?? 'refused');
      await abandon(begin); // the exchange may have happened: never repeated with the same code
      log(`manager: install exchange of ${childId} outcome unknown`);
      return fail('unknown');
    }
    if (oauth.appId !== row.app_id) return refuse('wrong_app');
    if (oauth.teamId !== workspaceId) return refuse('wrong_workspace');
    if (oauth.isEnterpriseInstall !== false) return refuse('org_wide');
    if (oauth.installerUserId !== row.approver_slack_user_id) return refuse('wrong_user');
    if (oauth.botOnly !== true || !oauth.botToken || (oauth.userScopes ?? []).length) return refuse('not_bot_only');
    const have = new Set(oauth.scopes);
    if ([...have].some((s) => !BOT_SCOPES.includes(s))) return refuse('extra_scope');
    if (BOT_SCOPES.some((s) => !have.has(s))) return refuse('missing_scope');
    // The token must say the same thing independently of the exchange reply.
    let seen;
    try { seen = await admin.authTest({ token: oauth.botToken }); } catch { return refuse('token_unverified'); }
    if (seen.teamId !== workspaceId || seen.botUserId !== oauth.botUserId || seen.isEnterpriseInstall !== false) return refuse('token_mismatch');
    // Before the token is published: is the child still the one that was approved?
    const now = await one('SELECT state, generation, fenced_at, app_id FROM slack_managed_children WHERE id = $1', [childId]);
    if (!now || now.state !== row.state || now.generation !== row.generation || now.fenced_at || now.app_id !== row.app_id) return refuse('child_changed');
    try {
      await storeInstall({ childId, appId: row.app_id, botUserId: oauth.botUserId, botToken: oauth.botToken, scopes: [...have] });
    } catch (e) {
      try { await admin.revoke({ token: oauth.botToken }); } catch { /* reported below */ }
      await abandon(begin);
      log(`manager: install of ${childId} could not be recorded`);
      throw e;
    }
    try { await finish(begin, row, 'active', 'installed', row.app_id); } catch {
      // stored but not recorded (the child changed at the last moment): the token must not stay usable
      try { await admin.revoke({ token: oauth.botToken }); } catch { log(`manager: token of ${childId} could not be revoked`); }
      try { await abandon(begin); } catch { /* no longer pending */ }
      return fail('child_changed');
    }
    return { ok: true, state: 'active' };
  }

  const retire = async (childId) => {
    let last = null;
    for (let i = 0; i < 8; i++) { // as many approved retire steps as are waiting
      const r = await runOnce({ childId, action: 'retire' });
      if (!r.handled) break;
      last = r;
      if (r.outcome.result !== 'done') break;
    }
    return { state: await stateOf(childId), last: last?.outcome ?? null };
  };

  return { runOnce, reconcile, recover, verifyInstall, retire };
}
