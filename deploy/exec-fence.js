// A time on disk, next to the deployment record, until which an exec this operator sent may still be running.
// writeDiskFile raises it before each piece leaves, so it holds even if the operator dies mid-write: the next
// operator to take the record's lock waits it out before it sends anything. The lock alone ends with the process.
import { constants } from 'node:fs';
import { open, readFile, rename } from 'node:fs/promises';
import { dirname } from 'node:path';

// No piece runs longer than about 2 minutes past its send (disk-files.js); a fence further out is not ours.
const MAX_AHEAD_MS = 10 * 60_000;

async function syncFolder(folder) {
  const handle = await open(folder, constants.O_RDONLY | constants.O_DIRECTORY);
  try { await handle.sync(); } finally { await handle.close(); }
}

export function createExecFence(file, { now = Date.now, sleep = (ms) => new Promise((r) => { setTimeout(r, ms); }) } = {}) {
  let held = 0;
  async function read() {
    let text;
    try { text = await readFile(file, { encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW }); }
    catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
    if (!/^\d{1,15}\n$/.test(text)) throw new Error('The exec fence next to the deployment record is unreadable');
    return Number(text.trim());
  }
  return {
    /** Waits until no exec sent by an earlier operator can still be running. */
    async waitOut() {
      const until = await read();
      if (until - now() > MAX_AHEAD_MS) throw new Error('The exec fence lies too far ahead; check the clock and the fence');
      held = Math.max(held, until);
      while (now() < until) await sleep(Math.min(until - now(), 10_000));
    },
    /** Durably moves the fence out to untilMs (never back) before an exec leaves. */
    async hold(untilMs) {
      if (!Number.isSafeInteger(untilMs)) throw new TypeError('A fence time is whole milliseconds');
      if (untilMs <= held) return;
      const part = `${file}.part`;
      const handle = await open(part, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
      try { await handle.writeFile(`${untilMs}\n`); await handle.sync(); } finally { await handle.close(); }
      await rename(part, file);
      await syncFolder(dirname(file));
      held = untilMs;
    },
  };
}
