// The service's day logs on the data disk (logs/YYYY-MM-DD.log, kept a week), which the operator's diagnose reads
// (archil.js). release.js opens them before the pre-migration backup, so a start that stops early still says why;
// start.js keeps writing to them once the service runs.
import { closeSync, constants, fstatSync, mkdirSync, openSync, readdirSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { mountOf, openOnDataDisk } from './isolate.js';

/** A writer of log chunks into folder, or null without one. It never throws: the first failure is reported once. */
export function diskLogs(folder, log) {
  if (!folder) return null;
  let day;
  let reported = false;
  return (chunk) => {
    try {
      const today = new Date().toISOString().slice(0, 10);
      if (day !== today) {
        mkdirSync(folder, { recursive: true, mode: 0o700 });
        const oldest = new Date(Date.now() - 6 * 86_400_000).toISOString().slice(0, 10);
        for (const file of readdirSync(folder)) {
          if (/^\d{4}-\d{2}-\d{2}\.log$/.test(file) && file.slice(0, 10) < oldest) unlinkSync(join(folder, file));
        }
        day = today;
      }
      if (chunk !== undefined) {
        // Never through a link: a daily file that is one is refused, since this may run as root before the supervisor has the folder.
        const fd = openSync(join(folder, `${day}.log`), constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
        try { writeSync(fd, chunk); } finally { closeSync(fd); }
      }
      reported = false;
    } catch {
      if (!reported) log('start: could not save service logs');
      reported = true;
    }
  };
}

const openAllowed = (folder) => openOnDataDisk(folder, process.getuid() === 0 ? {} : { root: folder });
/**
 * One line in today's log from a start that stops early, perhaps still as root: only in a folder that is there already and proven to be on the
 * data disk (any folder when not root), only in a plain file with one name, and nothing old is removed. Returns whether it was written; the console has the line anyway.
 */
export async function earlyLine(folder, line, { openFolder = openAllowed } = {}) {
  let found;
  let fd;
  try {
    found = await openFolder(folder);
    if (!found) return false;
    const now = new Date().toISOString();
    fd = openSync(`/proc/self/fd/${found.handle.fd}/${now.slice(0, 10)}.log`,
      constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || mountOf(fd) !== found.mount) return false;
    writeSync(fd, `${now} ${line}\n`);
    return true;
  } catch { return false; } finally {
    if (fd !== undefined) closeSync(fd);
    await found?.handle.close();
  }
}

/**
 * What another user's step of the start prints, line by line until it ends: its start lines (plain text, not too long) go to
 * log, which also saves them in the day log; anything else only to other (the console).
 */
export async function keepStartLines(stream, { log, other }) {
  for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
    if (/^start: [\x20-\x7e]{1,500}$/.test(line)) log(line); else other(line);
  }
}

/** Once everything this process has printed so far is out: with stdout a pipe, a process that ends loses what is still queued. */
export const printed = (stream = process.stdout) => new Promise((resolve) => { stream.write('', () => resolve()); });
