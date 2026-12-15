import { loadConfig } from '@archie/core';
import { createWorker } from './worker.js';

const worker = createWorker(loadConfig());
await worker.start();
// Keep the process alive until a queue is wired in (step 4).
const keepAlive = setInterval(() => {}, 1 << 30);
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    clearInterval(keepAlive);
    await worker.stop();
    process.exit(0);
  });
}
