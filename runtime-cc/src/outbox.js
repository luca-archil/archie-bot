// What the bot left in outbox/ for archie: facts it suggests its user shares with all their bots, one per file, written
// by the `archie` command. Read by the runner after Claude Code has ended, so that a suggestion travels with its own
// run's result and can't claim to be another bot's. The text is passed on unjudged: packages/memory does that.
import { unlink } from 'node:fs/promises';
import { BOT_ROOT, ScopeError } from '@archie/runtime';

const NAME = /^fact-[A-Za-z0-9]{1,32}$/;
const MAX_FILES = 5; // per run; more are thrown away
const MAX_BYTES = 1200;
const MAX_LOOKED_AT = 1000;

/** @param {object} scope  createScope() from @archie/runtime @returns {Promise<string[]>} */
export async function takeSuggestions(scope) {
  let dir;
  try { dir = await scope.openDir(`${BOT_ROOT}/outbox`); } catch (err) {
    if (err.code === 'ENOENT' || err instanceof ScopeError) return [];
    throw err;
  }
  try {
    const names = [];
    let seen = 0;
    for await (const e of await scope.entries(dir)) {
      if (NAME.test(e.name)) names.push(e.name);
      if (++seen >= MAX_LOOKED_AT) break;
    }
    const out = [];
    for (const name of names.sort()) {
      const text = out.length < MAX_FILES ? await read(scope, dir, name) : null;
      // Inside the open folder, and never through a link: that removes the link. One that can't be removed isn't passed
      // on, or it would be in every run.
      const gone = await unlink(`/proc/self/fd/${dir.fd}/${name}`).then(() => true, () => false);
      if (gone && text) out.push(text);
    }
    return out;
  } finally { await dir.close(); }
}

/** A plain file's text, or null for anything else: a link, a pipe, one that is too big or isn't text. */
async function read(scope, dir, name) {
  let file;
  try { file = await scope.openFileAt(dir, name); } catch { return null; }
  try {
    const buf = Buffer.alloc(MAX_BYTES + 1);
    const { bytesRead } = await file.read(buf, 0, buf.length, 0);
    if (bytesRead > MAX_BYTES) return null;
    return new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, bytesRead));
  } catch { return null; } finally { await file.close(); }
}
