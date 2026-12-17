// Identifies the running process independently of the provider's service metadata.
const [entry, release] = process.argv.slice(2);
if (!/^[a-f0-9]{64}$/.test(release ?? '') || !['start', 'keeper'].includes(entry)) throw new Error('Invalid release command');
if (entry === 'start') {
  const { connect, migrateUp } = await import('@archie/db');
  const { migrateOnStart } = await import('./migrate-on-start.js');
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
