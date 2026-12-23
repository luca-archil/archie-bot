/**
 * Something a surface shows for a while only ("is typing…"), so it is sent again until stop(). check: the caller's, asked before each time and
 * each new try; once it throws, nothing is sent any more. A send that fails is left to the next time, except the first, which start() throws.
 * @param {(o: { check: () => Promise<void> }) => Promise<unknown>} send
 * @param {{ check?: () => Promise<void> }} [o]
 */
export function repeating(send, o) {
  let timer = null;
  let over = false;
  const stop = () => { over = true; clearInterval(timer); };
  const check = async () => {
    try { await o?.check?.(); } catch (err) { stop(); throw err; }
    if (over) throw new Error('stopped'); // while it was being asked
  };
  const show = async () => { await check(); await send({ check }); };
  return {
    stop,
    async start(everyMs) {
      await show();
      timer = setInterval(() => { show().catch(() => {}); }, everyMs);
      timer.unref?.();
    },
  };
}
