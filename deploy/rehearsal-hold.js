// A rehearsed failure (archil-plan.js rehearseFailure) keeps its healthy candidate serving until whoever rehearses has captured it.
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

/** Waits until file holds this attempt's id, at most 20 minutes. The candidate is rejected either way. */
export async function holdForCapture({ file, attempt, sessions, limitMs = 20 * 60_000, everyMs = 2000, now = Date.now, sleep = delay, log = console.log }) {
  if (sessions) log(`Rehearsal: database sessions just seen: ${['gateway', 'web', 'worker'].map((s) => `${s} ${Number(sessions[s] ?? 0)}`).join(', ')}. A quiet gateway or web closes its own after 30 seconds.`);
  log(`Rehearsal: the new image is healthy and serving. Attempt ${attempt}. Capture it now, then write that attempt id to ${file}. It is rejected after that, or in ${Math.round(limitMs / 60_000)} minutes.`);
  const until = now() + limitMs;
  while (now() < until) {
    if ((await readFile(file, 'utf8').catch(() => '')).trim() === attempt) { log('Rehearsal: captured, rejecting the new image.'); return true; }
    await sleep(everyMs);
  }
  log('Rehearsal: nothing was captured in time, rejecting the new image.');
  return false;
}
