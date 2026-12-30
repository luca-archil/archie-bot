import { OwnershipError } from '@archie/provision';

const MAX_DELAY_MS = 60 * 60_000;
const REVOCATION_TIMEOUT_MS = 5_000;

function retryDelay(attempts) {
  return Math.min(MAX_DELAY_MS, 15_000 * 2 ** Math.max(0, Math.min(attempts - 1, 8)));
}

async function revokeWithin(revoke, userId, claim, timeoutMs) {
  const controller = new AbortController();
  const signal = claim.signal ? AbortSignal.any([claim.signal, controller.signal]) : controller.signal;
  let timer;
  let abort;
  try {
    signal.throwIfAborted();
    const stopped = new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => controller.abort(new Error('Tool revocation timed out')), timeoutMs);
    });
    await Promise.race([Promise.resolve().then(() => revoke(userId, { claim: claim.check, signal })), stopped]);
  } finally {
    clearTimeout(timer);
    if (abort) signal.removeEventListener('abort', abort);
  }
}

// If cleanup is unconfigured, only owners with no recorded or unresolved
// sandbox work can be removed without it. account_deletion_finish checks the same again, for everyone.
const needsProvisioner = `(u.sandbox_id IS NOT NULL OR u.shared_disk_id IS NOT NULL OR u.profile_disk_id IS NOT NULL OR u.home_disk_id IS NOT NULL
  OR EXISTS (SELECT 1 FROM bots b WHERE b.user_id = u.id AND b.disk_id IS NOT NULL)
  OR EXISTS (SELECT 1 FROM run_launches r WHERE r.user_id = u.id)
  OR EXISTS (SELECT 1 FROM user_locks l WHERE l.user_id = u.id AND
    (l.busy_id IS NOT NULL OR l.change_until > clock_timestamp()
      OR EXISTS (SELECT 1 FROM jsonb_each(l.runs) r WHERE (r.value)::numeric > extract(epoch FROM clock_timestamp()) * 1000))))`;

/** Run under the worker's existing job claim. Connectors supply best-effort revokers. */
export function createDeleteAccount({ db, provisioner, vault, discordVault = null, revokers = [], tell, ownershipError = OwnershipError, revokeTimeoutMs = REVOCATION_TIMEOUT_MS, copyWaitMs = 45_000, copyPollMs = 500, log = () => {} }) {
  const query = (sql, params) => db.query(sql, params);
  return async (job, claim) => {
    const ids = [job.id, job.claim_id, job.user_id];
    // The table has only a mark of the claim, which every worker can read; the claim itself is in the job, and only there.
    const live = "id = $1 AND claim_id = account_deletion_mark($2) AND user_id = $3 AND kind = 'delete_user' AND status = 'running' AND lease_until > clock_timestamp()";
    // The database's own check of the claim, in the routine that acts on it. False: another worker has the job now, or its time is up.
    const inDatabase = async (routine) => (await query(`SELECT ${routine}($1, $2, $3) AS ok`, [job.user_id, job.id, job.claim_id])).rows[0].ok;
    const release = async (status, delayMs) => (await query('SELECT account_deletion_release($1, $2, $3, $4, $5) AS ok', [job.user_id, job.id, job.claim_id, status, delayMs])).rows[0].ok;
    try {
      await claim.check();
      const { rows: [owner] } = await query(
        `SELECT ${needsProvisioner} AS resources,
          EXISTS (SELECT 1 FROM connections WHERE user_id = u.id
            AND (provider = 'anthropic' OR secret_ref IS NOT NULL))
            OR EXISTS (SELECT 1 FROM connection_secrets WHERE user_id = u.id) AS saved,
          EXISTS (SELECT 1 FROM discord_secrets WHERE user_id = u.id) AS discord_saved
         FROM users u WHERE u.id = $1 AND u.deleting_at IS NOT NULL`, [job.user_id]);
      if (!owner) return;
      if (owner.saved && !vault) throw new Error('Vault unavailable for account deletion');
      if (owner.discord_saved && !discordVault) throw new Error('Discord vault unavailable for account deletion');
      // Every own Discord app of this person is over from the start: nothing more is sent through it while the rest is undone.
      if (!await inDatabase('account_deletion_unlink')) return;
      if (owner.resources && !provisioner) throw new Error('Provisioner unavailable for account deletion');
      await provisioner?.settle(job.user_id, { claim: claim.check, deleting: true });
      const { rows: unsettled } = await query('SELECT 1 FROM run_launches WHERE user_id = $1 LIMIT 1', [job.user_id]);
      if (unsettled.length) throw new Error('The account still has an unconfirmed launch');
      await claim.check();
      if (revokers.length) {
        const { rows: attempt } = await query(
          `UPDATE users SET tools_revocation_attempted_at = now() WHERE id = $3 AND deleting_at IS NOT NULL
           AND tools_revocation_attempted_at IS NULL AND EXISTS (SELECT 1 FROM chores WHERE ${live}) RETURNING 1`, ids);
        if (attempt.length) {
          for (const revoke of revokers) {
            await claim.check();
            try { await revokeWithin(revoke, job.user_id, claim, revokeTimeoutMs); } catch (err) { log('tool revocation failed during deletion', { error: err.name }); }
          }
        }
      }

      await claim.check();
      await provisioner?.deleteUser(job.user_id, { claim: claim.check });
      // Every vault name of this person is written down and closed first: one still being saved is either in the vault before we delete it
      // there, or refused. A name stays on the list until the vault has deleted it, so a failed try finds it again.
      if (!await inDatabase('account_deletion_close')) return;
      const { rows: keys } = await query('SELECT ref FROM connection_secrets WHERE user_id = $1', [job.user_id]);
      const { rows: tokens } = await query('SELECT ref FROM discord_secrets WHERE user_id = $1', [job.user_id]);
      if (keys.length && !vault) throw new Error('Vault unavailable for account deletion');
      if (tokens.length && !discordVault) throw new Error('Discord vault unavailable for account deletion');
      for (const [store, refs] of [[vault, [`anthropic/${job.user_id}`, ...keys.map(({ ref }) => ref)]], [discordVault, tokens.map(({ ref }) => ref)]]) {
        if (!store) continue;
        for (const ref of new Set(refs)) {
          await claim.check();
          await store.delete(ref);
          if (!(await query('SELECT account_deletion_cleared($1, $2, $3, $4) AS ok', [job.user_id, job.id, job.claim_id, [ref]])).rows[0].ok) return;
        }
      }
      // The gateway's own copy of those tokens: while any run of the web program may still hold this person's tokens in its copy (it records that
      // before it writes, and clears it only when a later write that leaves them out is confirmed, or the run is retired), the account stays.
      // A missing or old heartbeat is not read as "gone": only a cleared record is. The record is checked whether or not canonical token rows remain (an earlier unlink deletes those first). With no record at all, no copy was ever written.
      {
        for (let waited = 0; ; waited += copyPollMs) {
          await claim.check();
          const { rows: held } = await query('SELECT 1 FROM gateway_copy_ack WHERE $1::uuid = ANY(holds) LIMIT 1', [job.user_id]);
          if (!held.length) break;
          if (waited >= copyWaitMs) throw new Error('The gateway copy of the tokens has not been cleared yet');
          await new Promise((resolve) => setTimeout(resolve, copyPollMs));
        }
      }
      await claim.check();
      // The only way an account ends (packages/db/src/runtime.js): no program can delete one itself.
      let result = await inDatabase('account_deletion_finish');
      if (result === 'resources' && provisioner) {
        // Archil gave no clear answer to a request above, and a later try of it worked. The lock on the machine then says for two minutes that
        // the first may still be carried out. Going over it once more waits for that and clears it, instead of leaving it to a try hours later.
        await provisioner.deleteUser(job.user_id, { claim: claim.check });
        await claim.check();
        result = await inDatabase('account_deletion_finish');
      }
      if (result === 'not_live') return;
      if (result === 'resources' && !provisioner) throw new Error('Provisioner unavailable for account deletion');
      if (result !== 'gone') throw new Error(`The account cannot go yet: ${result}`);
    } catch (err) {
      await claim.check();
      if (err instanceof ownershipError) {
        if (await release('failed', 0)) log('account deletion stopped for an ownership mismatch', { user: job.user_id });
        return;
      }
      if (await release('queued', retryDelay(job.attempts))) {
        log('account deletion will retry', { user: job.user_id, error: err.message === 'Provisioner unavailable for account deletion' || err.message === 'Vault unavailable for account deletion' ? err.message : err.name });
        if (job.attempts === 10) {
          log('account deletion is taking longer than expected', { user: job.user_id, attempts: job.attempts });
          await tell(job.tell, 'Deleting your account is taking longer than expected. I’ll keep trying.')
            .catch((err) => log('deletion update not delivered', { error: err.name }));
        }
      }
      return;
    }
    await tell(job.tell, 'Your archie account is gone.').catch((err) => log('deletion confirmation not delivered', { error: err.name }));
  };
}
