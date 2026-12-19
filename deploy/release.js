// Identifies the running process independently of the provider's service metadata.
const [entry, release] = process.argv.slice(2);
if (!/^[a-f0-9]{64}$/.test(release ?? '') || !['start', 'keeper'].includes(entry)) throw new Error('Invalid release command');
if (entry === 'start') {
  // From its first line, a start writes to the data disk's day log as well as the console, so a start that stops
  // before the service runs still says why there (archil.js diagnose reads it). Codes and versions only.
  const { diskLogs } = await import('./disk-log.js');
  const save = diskLogs(process.env.ARCHIE_LOG_DIR, (line) => console.error(line));
  const log = (line) => { console.log(line); save?.(`${new Date().toISOString()} ${line}\n`); };
  const said = new WeakSet();
  let start;
  log(`start: release ${release.slice(0, 16)} starting`);
  try {
    const { connect, migrateUp, appliedVersions, listMigrations } = await import('@archie/db');
    const { preMigrationBackup, failureCode, recordStartFailure } = await import('./pre-migration-backup.js');
    const { failureDetail } = await import('./hosting-reason.js');
    const { migrateOnStart } = await import('./migrate-on-start.js');
    const { toolMajor } = await import('./pg-tools.js');
    const { dirname } = await import('node:path');
    const dumpMajor = await toolMajor('pg_dump').catch((error) => { log(`start: pg_dump version unknown (${failureCode(error)})`); return null; });
    if (dumpMajor) log(`start: pg_dump version ${dumpMajor}`);
    // A backup first, inside Archil, when migrations are pending; if it fails, nothing is migrated (pre-migration-backup.js).
    const vaultPath = process.env.ARCHIE_VAULT_FILE;
    const dataPath = vaultPath && dirname(vaultPath);
    // Why a start stopped goes to failed.json on the data disk (codes only), for the operator's diagnose.
    const stopped = async (step, error, what) => {
      const code = failureCode(error);
      const detail = [failureDetail(error)].find((d) => d && d !== code);
      if (dataPath) await recordStartFailure({ dataPath, release, step, error }).catch(() => log('start: failed.json not written'));
      // No cause on purpose: Node prints an error's cause, which can repeat the connection string.
      const stop = new Error(`${what} (${code}${detail ? `, ${detail}` : ''})${step === 'backup' ? '; nothing was migrated' : ''}`);
      log(`start: ${stop.message}`);
      said.add(stop);
      return stop;
    };
    try {
      await preMigrationBackup({ databaseUrl: process.env.DATABASE_URL, dataPath, vaultPath, release, connect, appliedVersions, listMigrations, dumpMajor, log });
    } catch (error) {
      throw await stopped('backup', error, 'Pre-migration backup failed');
    }
    try {
      await migrateOnStart({ databaseUrl: process.env.DATABASE_URL, connect, migrateUp, log });
    } catch (error) {
      throw await stopped('migrate', error, 'Migration on start failed');
    }
    ({ start } = await import('./start.js'));
  } catch (error) {
    // Anything else that stops a start before the service runs: a module that will not load, a missing setting.
    if (!said.has(error)) log(`start: stopped before serving (${/^[A-Z][A-Z0-9_]{1,40}$/.test(String(error?.code)) ? error.code : 'ERROR'})`);
    throw error;
  }
  const service = start();
  service.server.prependListener('request', (req, res) => {
    if (req.url === '/healthz') res.setHeader('x-archie-release', release);
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, service.stop);
  process.exitCode = await service.done;
} else {
  const { startKeeper } = await import('./keeper.js');
  const server = startKeeper({ url: process.env.ARCHIE_HEALTH_URL, port: Number(process.env.PORT || 8080) });
  server.prependListener('request', (req, res) => {
    if (req.url === '/healthz') res.setHeader('x-archie-release', release);
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
    server.close();
    server.closeAllConnections();
  });
}
