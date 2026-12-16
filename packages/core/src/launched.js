/**
 * For a program started by deploy/start.js: stop when that is gone, as if told to. Call it before waiting for anything.
 * Until the program listens for SIGTERM itself this ends it at once; after that it gets afterMs to finish.
 */
export function stopWithLauncher({ afterMs = 27_000 } = {}) {
  if (!process.send) return; // started by hand
  const stop = () => {
    setTimeout(() => process.exit(1), afterMs).unref();
    process.kill(process.pid, 'SIGTERM');
  };
  if (process.connected) process.once('disconnect', stop); else stop();
}
