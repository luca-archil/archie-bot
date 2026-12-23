import { createDuePicker } from './due.js';

export function createWakeStep({ db, surfaces, log = () => {}, clock = Date.now, ...options }) {
  const picker = createDuePicker({ db, log, clock, ...options });
  const available = Object.keys(surfaces).filter((name) => surfaces[name]);
  let checking = null;
  let notifying = null;

  async function tell() {
    const notice = await picker.takeLimitNotice(available);
    if (!notice || !await picker.mayTell(notice)) return;
    const target = notice.home_channel;
    const surface = surfaces[target.surface];
    const text = `${notice.name} reached its limit of 20 scheduled, task, or watch runs for today. It can wake on its own again tomorrow.`;
    const check = async () => { if (!await picker.mayTell(notice)) throw new Error('not invited'); };
    if (target.channelId) await surface.post(target, text, { check });
    else await surface.dm(target, text, { check });
  }

  return {
    name: 'due',
    async tick() {
      // Page and chat I/O must not hold up model runs in the polling loop.
      checking ??= picker.tick().catch((err) => log('trigger tick failed', { error: err.name }))
        .finally(() => { checking = null; });
      // A post may have landed even if the response did not arrive. Claim once.
      notifying ??= tell().catch((err) => log('trigger limit notice failed', { error: err.name }))
        .finally(() => { notifying = null; });
    },
    async beforeRun(run) {
      try {
        const reservation = await picker.reserveRun(run);
        if (reservation.allowed) return;
        // The worker ignores this result if another worker took over.
        return { notBefore: reservation.retryAt ?? new Date(clock()) };
      } catch (err) {
        // A background run needs a recorded slot before it can use Claude.
        log('background run budget unavailable', { error: err.name });
        return { notBefore: new Date(clock() + 30_000) };
      }
    },
  };
}
