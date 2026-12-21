// The manager: the one program that calls Slack's app-management API. It takes one approved, unspent intent at a time, records
// the checkpoint in the database (which spends the approval) BEFORE any Slack call, makes the call, and records what happened.
// A call whose result is lost is never repeated: a create goes to create_unknown and is settled only by a lookup.
import { BOT_SCOPES, openArtifact } from './manifest.js';
import { beginInstall, StateError } from './oauth-state.js';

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

const INSTALLED = `SELECT 1 AS x FROM slack_managed_executions e JOIN slack_managed_children c ON c.id = e.child_id WHERE e.kind = 'result' AND e.outcome = 'installed' AND e.approval_id = $1`;
const BY_APPROVAL = `SELECT a.id AS approval_id, a.approver_slack_user_id, i.id AS intent_id, i.action, i.artifact, i.manifest_digest, i.icon_digest,
    c.id AS child_id, c.state, c.generation, c.app_id, c.route_id, c.manifest_digest AS child_manifest_digest
  FROM slack_managed_approvals a JOIN slack_managed_intents i ON i.id = a.intent_id JOIN slack_managed_children c ON c.id = a.child_id WHERE a.id = $1 AND c.environment = $2 AND c.workspace_id = $3 AND c.manager_app_id = $4`;

/**
 * @param {object} o
 * @param {{ query: Function }} o.db  the manager's own database login
 * @param {object} o.admin  createAdminClient(...), or the fake's `admin`
 * @param {{ now(): number }} [o.clock]
 * @param {(line: string) => void} [o.log]  never given a token, a secret or a manifest
 * @param {'dev'|'prod'} o.environment  @param {string} o.workspaceId  @param {string} o.managerAppId
 * @param {(o: { childId: string, appId: string, credentials: object }) => Promise<void>} [o.storeCredentials]  required to create: where a new app's secrets go
 * @param {(o: { childId: string, appId: string, botUserId: string, botToken: string, scopes: string[], attempt: string }) => Promise<void>} [o.storeInstall]  required to activate: STAGES the token under this attempt, not live
 * @param {(o: { childId: string, attempt: string }) => Promise<void>} [o.commitInstall]  required with storeInstall: makes the staged token of that exact attempt live, after the database says the install is active
 * @param {() => Promise<{ childId: string, attempt: string }[]>} [o.stagedInstalls]  the staged, not-yet-live tokens, for recoverInstalls(); botToken(childId) may also answer from a staged token for a fenced child, so a retire can still uninstall it
 * @param {(o: { childId: string, attempt: string }) => Promise<void>} [o.discardInstall]  withdraws the attempt's token, staged or already live  removes a staged token that never became live
 * @param {(childId: string) => Promise<string|null>} [o.botToken]  to uninstall; without it a retire stops before that step
 * @param {(childId: string) => Promise<{ clientId: string, clientSecret: string, redirectUri?: string }|null>} [o.credentials]  the child's own app credentials, to exchange an install code
 * @param {number} [o.leaseSeconds]  how long a started operation may stay pending before recover() treats its owner as gone
 */
export function createManager({ db, admin, clock = Date, log = () => {}, environment, workspaceId, managerAppId, storeCredentials, storeInstall, commitInstall, discardInstall, stagedInstalls, botToken, credentials, leaseSeconds = 300 }) {
  for (const [k, v] of Object.entries({ environment, workspaceId, managerAppId })) if (typeof v !== 'string' || !v) throw new Error(`the manager needs its ${k}`);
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
  async function perform(row, art, png, begin) {
    const { action } = row;
    if (action === 'create') {
      await admin.validateManifest({ manifest: art.manifest }).catch((e) => { e.beforeSend = true; throw e; });
      // Artwork is never applied by a create: it would run after the checkpoint is cleared. An icon is applied by an update.
      if (png) throw Object.assign(new Error('a create does not apply an icon'), { beforeSend: true, code: 'icon_on_create' });
      const made = await admin.createApp({ manifest: art.manifest });
      // Slack has made the app. Its id is the first thing written, before secrets or artwork can fail. The icon digest is not advanced here:
      // an icon on a create is tried afterwards, and the registered icon only moves with a confirmed artwork write (an update).
      // Write it first. If the reply is lost, the attempt's own result record decides; if it cannot be written at all, one statement
      // abandons the operation and keeps the id (the child is create_unknown WITH its app id).
      let recorded = false;
      for (let i = 0; i < 3 && !recorded; i++) {
        try { await finish(begin, row, 'awaiting_install_approval', 'created', made.appId, receipt()); recorded = true; } catch {
          const seen = await one(`SELECT 1 AS x FROM slack_managed_executions WHERE kind = 'result' AND outcome = 'created' AND approval_id = $1`, [row.approval_id]).catch(() => undefined);
          if (seen) recorded = true;
        }
      }
      if (!recorded) throw Object.assign(new Error('the new app could not be recorded'), { createdAppId: made.appId, code: 'app_not_recorded' });
      let problem = null;
      try {
        if (!storeCredentials) throw new Error('no place for the new app\'s secrets');
        if (!made.credentials) throw new Error('Slack returned no secrets');
        await storeCredentials({ childId: row.child_id, appId: made.appId, credentials: made.credentials });
      } catch { problem = 'credentials_not_stored'; log(`manager: app ${made.appId} was created but its secrets were not stored`); }
      return { recorded: true, to: 'awaiting_install_approval', problem };
    }
    if (action === 'update') {
      if (png && !admin.canSetIcon) throw Object.assign(new Error('the approved icon cannot be applied'), { beforeSend: true, code: 'icon_unsupported' });
      await admin.updateApp({ appId: row.app_id, manifest: art.manifest });
      // The manifest write is recorded as done; the registered icon only moves if the artwork write was confirmed.
      let note;
      if (png) { try { await admin.setIcon({ appId: row.app_id, png }); } catch { note = { code: 'icon_not_applied' }; log(`manager: icon of ${row.app_id} not applied`); } }
      return { to: row.state, outcome: 'updated', appId: row.app_id, ...(note ? { receiptError: note } : {}) };
    }
    if (action === 'request_install') {
      // Nothing is sent to Slack: the install happens in the admin's browser. An app whose secrets are not kept cannot be installed.
      if (!(credentials && await credentials(row.child_id))) throw Object.assign(new Error('the app has no stored credentials'), { beforeSend: true, code: 'no_credentials' });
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
        // Revoking a token leaves the bot installed. Only Slack's own removal of the app from the workspace (apps.uninstall, ok: true) ends
        // the installation; without a token and the app's credentials nothing here can prove it, and the child waits for an operator.
        const token = botToken ? await botToken(row.child_id) : null;
        const creds = credentials ? await credentials(row.child_id) : null;
        if (!token || !creds) throw Object.assign(new Error('no token to uninstall with'), { beforeSend: true, code: 'no_token' });
        await admin.uninstall({ token, clientId: creds.clientId, clientSecret: creds.clientSecret });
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
      done = await perform(row, art, png, begin);
    } catch (e) {
      if (e.beforeSend) { // nothing was sent: the child stays where it was, and the approval is spent
        await settle(() => finish(begin, row, row.state, 'failed_before_send', null, receipt(e)), begin);
        return out('refused', await stateOf(row.child_id), e.code);
      }
      if (e.createdAppId) { // Slack made the app but its record is not written: one statement keeps the id and clears the operation
        try { await db.query('SELECT slack_managed_abandon_known($1, $2)', [begin, e.createdAppId]); } catch { log(`manager: app ${e.createdAppId} was created and could not be recorded: record it by hand`); }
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
    if (done.recorded) return out(done.problem ? 'unknown' : 'done', done.to, done.problem ?? undefined);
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
    const c = await one('SELECT state, route_id, app_id FROM slack_managed_children WHERE id = $1 AND environment = $2 AND workspace_id = $3 AND manager_app_id = $4', [childId, environment, workspaceId, managerAppId]);
    if (!c || c.state !== 'create_unknown') return 'still_unknown';
    const call0 = (outcome, appId) => db.query('SELECT slack_managed_reconcile($1, $2, $3, $4::jsonb)', [childId, outcome, appId, JSON.stringify(receipt())]);
    if (c.app_id) { await call0('proven_present', c.app_id); return 'found'; } // Slack itself gave this id in the create reply
    let found;
    try { found = await admin.findApp({ routeId: c.route_id }); } catch { return 'still_unknown'; }
    const call = (outcome, appId) => db.query('SELECT slack_managed_reconcile($1, $2, $3, $4::jsonb)', [childId, outcome, appId, JSON.stringify(receipt())]);
    if (found?.found === true && typeof found.appId === 'string') { await call('proven_present', found.appId); return 'found'; }
    if (found?.found === false) { await call('proven_absent', null); await db.query('SELECT slack_managed_release_slot($1)', [childId]); return 'absent'; }
    return 'still_unknown';
  }

  /**
   * An install callback: is it exactly the install that was approved? The one-use state is tied to the approved request_install it
   * was issued for; spending it, checking the approval and writing the checkpoint are one database step, done BEFORE the code is
   * exchanged. The token is staged under that attempt and goes live only after the database says the install is active. A token
   * is revoked automatically only when the exchange was made with this app's own credentials in this attempt; any other mismatch
   * is recorded for an operator, not acted on. Returns { ok: true, state, live } or { ok: false, reason }.
   */
  async function verifyInstall({ childId, state, code }) {
    const fail = (reason) => ({ ok: false, reason });
    if (!storeInstall || !commitInstall) throw new Error('no place for the install\'s token');
    let began;
    try { began = await beginInstall({ db, state, childId, environment, workspaceId, managerAppId }); } catch (e) { if (e instanceof StateError) return fail(e.reason); throw e; }
    const begin = began.begin;
    const row = await one(BY_APPROVAL, [began.approvalId, environment, workspaceId, managerAppId]);
    if (!row) { await db.query('SELECT slack_managed_abandon($1)', [begin]).catch(() => {}); return fail('not_approved'); } // before any credential is read
    let oauth = null; let revoked = false; let verified = false; // verified: Slack itself says this token is the expected workspace's bot of this app
    const discard = async () => { if (discardInstall) { try { await discardInstall({ childId, attempt: begin }); } catch { log(`manager: staged token of ${childId} not discarded`); } } };
    // A refusal is recorded; a token from this exchange is revoked when the evidence says it is ours (the app's own credentials were used)
    // and the problem is not about whose token it is. If it cannot be revoked, or is not ours to revoke, the receipt says cleanup is pending.
    const refuse = async (reason, { revoke = verified } = {}) => {
      let code_ = reason;
      if (oauth?.botToken) {
        if (revoke && verified && oauth.appId === row.app_id) { try { await admin.revoke({ token: oauth.botToken }); revoked = true; } catch { log(`manager: a refused install's token of ${childId} could not be revoked`); } }
        if (!revoked) code_ = `${reason}_cleanup_pending`.slice(0, 64);
      }
      await discard();
      try { await finish(begin, row, row.state, 'refused', null, receipt({ code: code_ })); } catch (e) { try { await abandon(begin); } catch { /* no longer pending */ } log('manager: an outcome could not be recorded'); throw e; }
      return fail(reason);
    };
    const creds = credentials ? await credentials(childId) : null;
    if (!creds || typeof code !== 'string' || !code) return refuse('no_credentials');
    // Anything awaited since the checkpoint (the credential read) may have let a deletion or replacement commit: the attempt must still
    // hold the child, unfenced, immediately before the code is sent. (The post-exchange check below still guards staging.)
    const still = await one(`SELECT 1 AS x FROM slack_managed_children c JOIN slack_managed_approvals a ON a.id = $4 WHERE c.id = $1 AND c.pending_op = $2 AND c.fenced_at IS NULL AND c.generation = $3 AND c.state = 'verifying_install' AND a.expires_at > now()`, [childId, begin, row.generation, row.approval_id]).catch(() => undefined);
    if (!still) { await abandon(begin); return fail('child_changed'); }
    try {
      oauth = await admin.exchangeCode({ clientId: creds.clientId, clientSecret: creds.clientSecret, code, redirectUri: creds.redirectUri });
    } catch (e) {
      if (e.refused) return refuse(e.code ?? 'refused');
      await abandon(begin); // the exchange may have happened: never repeated with the same code
      log(`manager: install exchange of ${childId} outcome unknown`);
      return fail('unknown');
    }
    if (oauth.appId !== row.app_id) return refuse('wrong_app', { revoke: false });
    // Whose token this is is established first, independently of the exchange reply (Slack's workspace bot reply has no enterprise
    // field: the workspace/org-wide check is the exchange's). Only a token verified as the expected installation is ever revoked on
    // our own initiative; anything else is recorded as cleanup pending, for an operator.
    const seen = oauth.botToken ? await admin.authTest({ token: oauth.botToken }).catch(() => null) : null;
    verified = !!seen && seen.teamId === workspaceId && seen.botUserId === oauth.botUserId && !seen.orgWide;
    if (oauth.teamId !== workspaceId) return refuse('wrong_workspace', { revoke: false });
    if (oauth.isEnterpriseInstall !== false) return refuse('org_wide', { revoke: false });
    if (oauth.installerUserId !== row.approver_slack_user_id) return refuse('wrong_user');
    if (oauth.botOnly !== true || !oauth.botToken || (oauth.userScopes ?? []).length) return refuse('not_bot_only');
    const have = new Set(oauth.scopes);
    if ([...have].some((s) => !BOT_SCOPES.includes(s))) return refuse('extra_scope');
    if (BOT_SCOPES.some((s) => !have.has(s))) return refuse('missing_scope');
    if (!seen) return refuse('token_unverified', { revoke: false });
    if (!verified) return refuse('token_mismatch', { revoke: false });
    // Before the token is staged: is this still the attempt that is pending, on the child that was approved?
    const now = await one('SELECT state, generation, fenced_at, app_id, pending_op FROM slack_managed_children WHERE id = $1', [childId]);
    if (!now || now.pending_op !== begin || now.state !== row.state || now.generation !== row.generation || now.fenced_at || now.app_id !== row.app_id) {
      // the attempt may have been abandoned by recovery: it has no pending record to finish, so only the token is dealt with
      if (oauth.botToken) { try { await admin.revoke({ token: oauth.botToken }); } catch { log(`manager: a stale install's token of ${childId} could not be revoked`); } }
      await discard();
      if (now?.pending_op === begin) { try { await abandon(begin); } catch { /* no longer pending */ } }
      return fail('child_changed');
    }
    try {
      await storeInstall({ childId, appId: row.app_id, botUserId: oauth.botUserId, botToken: oauth.botToken, scopes: [...have], attempt: begin });
    } catch (e) {
      try { await admin.revoke({ token: oauth.botToken }); } catch { /* the receipt below says so */ }
      await discard();
      try { await abandon(begin); } catch { /* no longer pending */ }
      log(`manager: install of ${childId} could not be staged`);
      throw e;
    }
    let known = true; // do we know what the database holds?
    try { await finish(begin, row, 'active', 'installed', row.app_id); } catch {
      // Did the database commit before the reply was lost? Ask by the attempt's own result. If that cannot be read, nothing is revoked or discarded.
      let r;
      try { r = await one(INSTALLED, [row.approval_id]); } catch { known = false; }
      if (known && !r) {
        try { await admin.revoke({ token: oauth.botToken }); } catch { log(`manager: token of ${childId} could not be revoked`); }
        await discard();
        try { await abandon(begin); } catch { /* no longer pending */ }
        return fail('child_changed');
      }
      if (!known) { log(`manager: install of ${childId} outcome unknown; its token stays staged`); return fail('unknown'); }
    }
    return { ok: true, state: 'active', live: await publish({ childId, attempt: begin, approvalId: row.approval_id }) };
  }

  // Makes a staged token live, only while the install is still the current, unfenced one the database recorded.
  async function publish({ childId, attempt, approvalId }) {
    const read = () => one(`SELECT c.state, c.fenced_at, c.pending_op, c.generation, c.app_id FROM slack_managed_children c WHERE c.id = $1 AND c.environment = $2 AND c.workspace_id = $3 AND c.manager_app_id = $4`, [childId, environment, workspaceId, managerAppId]);
    const current = async (c) => !!c && c.state === 'active' && !c.fenced_at && !c.pending_op && !!(await one(INSTALLED, [approvalId]));
    const first = await read();
    if (!(await current(first))) { log(`manager: the staged token of ${childId} was not made live`); return false; }
    // commitInstall gets the exact install it may publish and must itself refuse, atomically with its own write (one transaction that
    // locks the child), unless the child is still active, unfenced and at this generation with this app: a check here cannot be atomic.
    let acknowledged = false;
    for (let i = 0; i < 2 && !acknowledged; i++) {
      // A write that committed and lost its reply looks like a failure: whatever it returned, the database is read afterwards.
      try { await commitInstall({ childId, attempt, generation: first.generation, appId: first.app_id, approvalId }); acknowledged = true; } catch { /* read, then maybe tried again */ }
      let verdict; // true: still ours and live-able; false: the database says it is not; undefined: could not be read
      try { const now = await read(); verdict = await current(now); } catch { verdict = undefined; }
      if (verdict === undefined) { log(`manager: the state of ${childId} could not be read after its token was published; nothing is withdrawn`); return false; } // retried by recoverInstalls
      if (!verdict) {
        // fenced or changed: whatever the store holds for this attempt, live or not, is withdrawn
        if (discardInstall) { try { await discardInstall({ childId, attempt }); } catch { log(`manager: a token published across a fence for ${childId} could not be withdrawn`); } }
        log(`manager: the install of ${childId} was fenced while its token was published; withdrawn`);
        return false;
      }
      if (acknowledged) return true;
    }
    log(`manager: install of ${childId} is active but its token is not live yet`);
    return false;
  }

  /** After a crash: staged tokens whose install the database recorded as active are made live; the rest stay staged for an operator. */
  async function recoverInstalls() {
    if (!stagedInstalls || !commitInstall) return { published: 0, pending: 0 };
    let published = 0; let pending = 0;
    for (const st of await stagedInstalls()) {
      const b = await one(`SELECT approval_id FROM slack_managed_executions WHERE id = $1 AND kind = 'begin'`, [st.attempt]).catch(() => undefined);
      if (b && await publish({ childId: st.childId, attempt: st.attempt, approvalId: b.approval_id }).catch(() => false)) published++; else pending++;
    }
    return { published, pending };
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

  return { runOnce, reconcile, recover, recoverInstalls, verifyInstall, retire };
}
