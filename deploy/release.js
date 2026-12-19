// Identifies the running process independently of the provider's service metadata.
const [entry, release] = process.argv.slice(2);
if (!/^[a-f0-9]{64}$/.test(release ?? '') || !['start', 'keeper'].includes(entry)) throw new Error('Invalid release command');
if (entry === 'start') {
  const { connect, migrateUp, appliedVersions, listMigrations } = await import('@archie/db');
  const { preMigrationBackup, failureCode } = await import('./pre-migration-backup.js');
  const { migrateOnStart } = await import('./migrate-on-start.js');
  const { dirname } = await import('node:path');
  // A backup first, inside Archil, when migrations are pending; if it fails, nothing is migrated (pre-migration-backup.js).
  const vaultPath = process.env.ARCHIE_VAULT_FILE;
  try {
    await preMigrationBackup({ databaseUrl: process.env.DATABASE_URL, dataPath: vaultPath && dirname(vaultPath), vaultPath,
      release, connect, appliedVersions, listMigrations });
  } catch (error) {
    // No cause on purpose: Node prints an error's cause, which can repeat the connection string.
    // eslint-disable-next-line preserve-caught-error -- the cause can carry the connection string
    throw new Error(`Pre-migration backup failed (${failureCode(error)}); nothing was migrated`);
  }
  await migrateOnStart({ databaseUrl: process.env.DATABASE_URL, connect, migrateUp });
  const { start } = await import('./start.js');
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
