import { loadConfig } from '@archie/core';
import { createGateway } from './server.js';

const config = loadConfig();
const server = createGateway(config);
server.listen(config.gateway.port, () => {
  console.log(`gateway listening on :${server.address().port}`);
  if (config.missing.length) console.log(`not configured yet: ${config.missing.join(', ')}`);
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));
