// ARCHIE_RELAY=clean: between tools with their keys in each sandbox's network rules and tools at the relay. Goes over everyone with a
// sandbox, one at a time, and has the old keys, mounts and programs taken out (provisioner.clearTools), until nobody is left. Then
// the sandboxes Archil has are compared with the record: one made without our hearing of it may hold keys as well, and is never touched.
// Says how many, and never whose. A restart begins again: doing it twice costs a cold start and changes nothing else.
// A key a tool gave back and a bot kept elsewhere is out of its reach: only its provider can end that one.
import { MachineLimitError, ToolsNotGoneError } from '@archie/provision';

const LONGEST_MS = 30 * 60_000;

/** @param {{ rows: Function, provisioner: object, log: Function, retryMs: number, going: () => boolean }} o  going: false once the worker stops */
export function createCleanTools({ rows, provisioner, log, retryMs, going }) {
  const cleared = new Set(); // sandboxes
  const gone = new Set(); // sandboxes Archil says it doesn't have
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
      const recorded = () => rows('SELECT id, sandbox_id AS sandbox FROM users WHERE sandbox_id IS NOT NULL ORDER BY id');
      const done = (sandbox) => cleared.has(sandbox) || gone.has(sandbox) || unproven.has(sandbox);
      for (const { id, sandbox } of await recorded()) {
        if (!going()) return;
        if (done(sandbox)) continue;
        // Not in line behind a long run: the person's next messages would wait there too.
        if ((await rows("SELECT 1 FROM runs WHERE user_id = $1 AND status = 'running' LIMIT 1", [id])).length) { why.running += 1; continue; }
        try { const was = await provisioner.clearTools(id, { claim }); if (was) cleared.add(was); else gone.add(sandbox); } catch (err) {
          if (!going()) return;
          if (err instanceof ToolsNotGoneError) unproven.add(sandbox);
          else why[err instanceof MachineLimitError ? 'no_room' : 'other'] += 1;
        }
      }
      // Asked for, and never clearly answered. After an hour it would be in Archil's list (provisioner.js, UNHEARD_MS). Looked at on both
      // sides of the list: one whose hour ends meanwhile may be missing from it, and one may be asked for meanwhile.
      const waiting = async () => (await rows("SELECT user_id FROM machine_slots WHERE create_sent_at > clock_timestamp() - interval '1 hour'")).map((r) => r.user_id);
      const before = await waiting();
      const there = await provisioner.listMachines();
      const unanswered = new Set([...before, ...await waiting()]).size;
      const known = new Set((await recorded()).map((r) => r.sandbox));
      if (!going()) return;
      // Where the list and what we saw of that sandbox disagree, neither shows anything: it is gone over again.
      for (const s of known) if (there.includes(s) ? gone.delete(s) : cleared.delete(s)) why.other += 1;
      why.new = Math.max(0, [...known].filter((s) => !done(s)).length - why.running - why.no_room - why.other); // made since this pass began
      const unrecorded = there.filter((s) => !known.has(s)).length;
      const left = why.running + why.no_room + why.other + why.new;
      finished = !left && !unanswered && !unrecorded;
      const counts = { cleared: cleared.size, left, ...(left ? why : {}), unproven: unproven.size, unanswered, unrecorded };
      log('old tool access', Object.fromEntries(Object.entries(counts).map(([k, n]) => [k, String(n)])));
      if (finished && !unproven.size) log("old tool access: archie's rules, mounts and programs are gone from every sandbox");
      else if (unproven.size || unrecorded) log('old tool access: NOT shown to be gone everywhere');
      at = Date.now() + wait;
      wait = Math.min(wait * 2, LONGEST_MS);
    },
  };
}
