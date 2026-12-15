// Worker: takes run(bot, event) jobs off the queue, wakes the bot's sandbox, runs the runtime,
// streams the reply back through the gateway, then lets the sandbox pause.
// Skeleton only: no queue yet (step 4) and no sandbox provisioning yet (step 3).

/**
 * @param {{ missing: readonly string[] }} _config
 * @param {{ log?: (msg: string) => void }} [opts]
 */
export function createWorker(_config, { log = console.log } = {}) {
  let running = false;
  return {
    get running() { return running; },
    async start() {
      running = true;
      log('worker started (skeleton: no queue connected yet)');
    },
    async stop() {
      running = false;
      log('worker stopped');
    },
  };
}
