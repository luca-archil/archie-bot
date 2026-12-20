// The service's day logs on the data disk (logs/YYYY-MM-DD.log, kept a week), which the operator's diagnose reads
// (archil.js). release.js opens them before the pre-migration backup, so a start that stops early still says why;
// start.js keeps writing to them once the service runs.
import { closeSync, constants, mkdirSync, openSync, readdirSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';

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
