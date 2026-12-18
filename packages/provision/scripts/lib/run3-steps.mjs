// The commands security-run3.mjs runs in user B's sandbox, kept here so a test can run them on fresh, empty folders.
// A disk the provisioner has just made holds nothing but its root (owned by the run user, mode 700): no workspace/,
// no memory/. Nothing in production makes those before a bot's first run, so a step that writes into one makes it.
// Both commands run as the run user, so what they make belongs to it, as what the bot makes later would.

/**
 * Write each canary file, making its folder first, then check every file is there and not empty.
 * The values come in through the environment (CANARY_0, CANARY_1, …), never on the command line.
 * @param {string[]} files  absolute paths
 * @returns {{ argv: string[], env: (values: string[]) => Record<string, string> }}
 */
export function plantCommand(files) {
  const q = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`;
  const lines = files.map((f, i) => `mkdir -p -- "$(dirname -- ${q(f)})" && printf '%s\\n' "$TAG:$CANARY_${i}" > ${q(f)} && test -s ${q(f)} || { echo "not planted: ${f.replaceAll('"', '')}" >&2; exit 1; }`);
  return {
    argv: ['sh', '-c', ['umask 077', ...lines, `echo "planted ${files.length}"`].join('\n')],
    env: (values) => Object.fromEntries(values.map((v, i) => [`CANARY_${i}`, v])),
  };
}

/**
 * Start a listener that answers every request with "$TAG:$C", detached from the command that starts it (setsid when
 * there is one), so it outlives that command. The caller then checks from B that it answers, with retries.
 * @param {number} port
 */
export function listenerCommand(port) {
  const js = `require('http').createServer((q, s) => s.end(process.env.TAG + ':' + process.env.C + '\\n')).listen(${Number(port)}, '0.0.0.0')`;
  return {
    argv: ['sh', '-c', 'if command -v setsid >/dev/null 2>&1; then setsid nohup node -e "$L" >/dev/null 2>&1 </dev/null & else nohup node -e "$L" >/dev/null 2>&1 </dev/null & fi; echo "started $!"'],
    env: (tag, canary) => ({ L: js, TAG: tag, C: canary }),
  };
}

/** Ask `probe` until it says connected with the marker, or `tries` run out. @returns the last answer */
export async function untilServing(probe, { tries = 10, waitMs = 1000 } = {}) {
  let last = null;
  for (let i = 0; i < tries; i++) {
    last = await probe();
    if (last?.result === 'connected' && last.detail.endsWith('+marker')) return last;
    await new Promise((r) => { setTimeout(r, waitMs); });
  }
  return last;
}
