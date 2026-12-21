// The manager: the one program that calls Slack's app-management API. It takes one approved, unspent intent at a time, records
// the checkpoint in the database (which spends the approval) BEFORE any Slack call, makes the call, and records what happened.
// A call whose result is lost is never repeated: a create goes to create_unknown and is settled only by a lookup.
import { BOT_SCOPES, openArtifact } from './manifest.js';
import { consumeState, StateError } from './oauth-state.js';

const NAME = /^[a-z_]{1,64}$/;
const NEXT = `SELECT a.id AS approval_id, a.approver_slack_user_id, i.id AS intent_id, i.action, i.artifact, i.manifest_digest, i.icon_digest,
    c.id AS child_id, c.state, c.generation, c.app_id, c.route_id
  FROM slack_managed_approvals a
  JOIN slack_managed_intents i ON i.id = a.intent_id
  JOIN slack_managed_children c ON c.id = a.child_id
  WHERE NOT EXISTS (SELECT 1 FROM slack_managed_consumptions k WHERE k.approval_id = a.id)
    AND a.expires_at > now() AND c.environment = $1 AND c.workspace_id = $2 AND c.manager_app_id = $3
    AND c.pending_op IS NULL AND c.generation = a.generation AND c.state <> 'retired'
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
 */
export function createManager({ db, admin, clock = Date, log = () => {}, environment, workspaceId, managerAppId, storeCredentials, storeInstall, botToken }) {
  const skipped = new Set(); // approvals that cannot be used (a changed artifact): not tried again by this process
  const receipt = (e) => ({ observed_at: new Date(clock.now()).toISOString(), ...(e?.code && NAME.test(e.code) ? { error_code: e.code } : {}) });
  const one = async (sql, params) => (await db.query(sql, params)).rows[0];
  const finish = (begin, row, to, outcome, appId, rcpt) => db.query('SELECT slack_managed_finish($1, $2, $3, $4, $5, $6, $7::jsonb)',
    [begin, row.state, row.generation, outcome, to, appId ?? null, JSON.stringify(rcpt ?? receipt())]);
  const abandon = (begin) => db.query('SELECT slack_managed_abandon($1)', [begin]);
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
      const made = await admin.createApp({ manifest: art.manifest });
      if (!storeCredentials) throw Object.assign(new Error('no place for the new app\'s secrets'), { unknown: true, code: 'no_store' });
      await storeCredentials({ childId: row.child_id, appId: made.appId, credentials: made.credentials });
      return { to: 'awaiting_install_approval', outcome: 'created', appId: made.appId };
    }
    if (action === 'update') {
      await admin.updateApp({ appId: row.app_id, manifest: art.manifest });
      if (png) await admin.setIcon({ appId: row.app_id, png });
      return { to: row.state, outcome: 'updated', appId: row.app_id };
    }
    if (action === 'request_install') {
      // Nothing is sent to Slack: the install happens in the admin's browser. The state moves so the link can be shown.
      return { to: 'verifying_install', outcome: 'unknown', appId: null, noCall: true };
    }
    // retire: one step per approval, by the state the child is in
    switch (row.state) {
      case 'creating': return { to: 'retired', outcome: 'proven_absent', appId: null, noCall: true };
      case 'awaiting_install_approval': return { to: 'delete_pending', outcome: 'failed_before_send', appId: null, noCall: true };
      case 'verifying_install': case 'active': return { to: 'disabled', outcome: 'failed_before_send', appId: null, noCall: true };
      case 'disabled': return { to: 'uninstall_pending', outcome: 'failed_before_send', appId: null, noCall: true };
      case 'uninstall_pending': {
        const token = botToken ? await botToken(row.child_id) : null;
        if (!token) throw Object.assign(new Error('no token to uninstall with'), { beforeSend: true, code: 'no_token' });
        try { await admin.revoke({ token }); } catch (e) {
          if (e.refused && ['invalid_auth', 'token_revoked', 'token_expired', 'account_inactive'].includes(e.code)) return { to: 'delete_pending', outcome: 'proven_absent', appId: null };
          throw e;
        }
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
    try { begin = (await one('SELECT slack_managed_begin($1) AS id', [row.approval_id])).id; } catch {
      skipped.add(row.approval_id); // spent by another process, expired, or no longer fits the child
      log(`manager: could not begin intent ${row.intent_id}`);
      return { handled: 0, outcome: null };
    }
    try {
      const done = await perform(row, art, png);
      await finish(begin, row, done.to, done.outcome, done.appId);
      if (done.to === 'retired') await db.query('SELECT slack_managed_release_slot($1)', [row.child_id]);
      return out('done', done.to);
    } catch (e) {
      if (e.beforeSend) { // nothing was sent: the child stays where it was, and the approval is spent
        await finish(begin, row, row.state, 'failed_before_send', null, receipt(e));
        return out('refused', row.state, e.code);
      }
      if (e.refused) {
        await finish(begin, row, row.action === 'create' ? 'create_unknown' : row.state, 'refused', null, receipt(e));
        return out('refused', row.action === 'create' ? 'create_unknown' : row.state, e.code);
      }
      // may have happened, or our own failure after it did: never repeated
      await abandon(begin);
      log(`manager: intent ${row.intent_id} outcome unknown`);
      return out('unknown', await stateOf(row.child_id), e.code);
    }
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
   * An install callback, after the code was exchanged: is it exactly the install that was approved? Nothing is spent and nothing
   * changes unless every check passes. Needs an approved, unspent request_install for the child (the second one: the first
   * moved it to verifying_install). Returns { ok: true, state } or { ok: false, reason }.
   */
  async function verifyInstall({ childId, oauth, state }) {
    const row = await one(NEXT, [environment, workspaceId, managerAppId, [...skipped], childId, 'request_install', true]);
    if (!row || row.state !== 'verifying_install') return { ok: false, reason: 'not_approved' };
    let consumed;
    try { consumed = await consumeState({ db, state }); } catch (e) { if (e instanceof StateError) return { ok: false, reason: e.reason }; throw e; }
    const fail = (reason) => ({ ok: false, reason });
    if (consumed.childId !== childId) return fail('wrong_app');
    if (!oauth || oauth.appId !== row.app_id) return fail('wrong_app');
    if (oauth.teamId !== workspaceId) return fail('wrong_workspace');
    if (oauth.isEnterpriseInstall === true) return fail('org_wide');
    if (oauth.installerUserId !== row.approver_slack_user_id) return fail('wrong_user');
    if (!Array.isArray(oauth.scopes) || !oauth.botToken) return fail('not_bot_only');
    if ((oauth.userScopes ?? []).length) return fail('not_bot_only');
    const have = new Set(oauth.scopes);
    if ([...have].some((s) => !BOT_SCOPES.includes(s))) return fail('extra_scope');
    if (BOT_SCOPES.some((s) => !have.has(s))) return fail('missing_scope');
    if (!storeInstall) throw new Error('no place for the install\'s token');
    let begin;
    try { begin = (await one('SELECT slack_managed_begin($1) AS id', [row.approval_id])).id; } catch { return fail('not_approved'); }
    try {
      await storeInstall({ childId, appId: row.app_id, botUserId: oauth.botUserId, botToken: oauth.botToken, scopes: [...have] });
      await finish(begin, row, 'active', 'installed', row.app_id);
      return { ok: true, state: 'active' };
    } catch (e) {
      await abandon(begin);
      log(`manager: install of ${childId} could not be recorded`);
      throw e;
    }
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

  return { runOnce, reconcile, verifyInstall, retire };
}
