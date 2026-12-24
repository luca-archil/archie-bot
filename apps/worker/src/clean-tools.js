// ARCHIE_RELAY=clean: between tools with their keys in each sandbox's network rules and tools at the relay. Goes over everyone with a
// sandbox, one at a time, and has the old keys, mounts and programs taken out (provisioner.clearTools), until nobody is left.
// Says how many, and never whose. A restart begins again: doing it twice costs a cold start and changes nothing else.
import { MachineLimitError, ToolsNotGoneError } from '@archie/provision';

const LONGEST_MS = 30 * 60_000;

/** @param {{ rows: Function, provisioner: object, log: Function, retryMs: number, going: () => boolean }} o  going: false once the worker stops */
export function createCleanTools({ rows, provisioner, log, retryMs, going }) {
  const cleared = new Map(); // sandbox -> machines with its owner's labels that aren't on record
  const unproven = new Set(); // sandboxes it was done for, without proof. Not tried again: someone has to look
  const claim = async () => { if (!going()) throw new Error('stopping'); };
  let at = 0;
  let wait = retryMs;
  let finished = false;

  return {
    due: () => !finished && Date.now() >= at,
    async pass() {
      at = Date.now() + wait; // also if this one breaks off
      const why = { running: 0, no_room: 0, other: 0 };
      for (const { id, sandbox } of await rows('SELECT id, sandbox_id AS sandbox FROM users WHERE sandbox_id IS NOT NULL ORDER BY id')) {
        if (!going()) return;
        if (cleared.has(sandbox) || unproven.has(sandbox)) continue;
        // Not in line behind a long run: the person's next messages would wait there too.
        if ((await rows("SELECT 1 FROM runs WHERE user_id = $1 AND status = 'running' LIMIT 1", [id])).length) { why.running += 1; continue; }
        try { cleared.set(sandbox, (await provisioner.clearTools(id, { claim })).unrecorded); } catch (err) {
          if (!going()) return;
          if (err instanceof ToolsNotGoneError) unproven.add(sandbox);
          else why[err instanceof MachineLimitError ? 'no_room' : 'other'] += 1;
        }
      }
      const left = why.running + why.no_room + why.other;
      finished = !left;
      const counts = { cleared: cleared.size, left, ...(left ? why : {}), unproven: unproven.size, unrecorded: [...cleared.values()].reduce((a, b) => a + b, 0) };
      log('old tool access', Object.fromEntries(Object.entries(counts).map(([k, n]) => [k, String(n)])));
      if (finished) log(unproven.size ? 'old tool access: NOT shown to be gone everywhere' : 'old tool access: gone everywhere');
      at = Date.now() + wait;
      wait = Math.min(wait * 2, LONGEST_MS);
    },
  };
}
