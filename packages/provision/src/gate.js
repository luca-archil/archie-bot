// How the step-4 gate decides. `node --test` exits 0 when its name pattern matches nothing or a test is skipped,
// so an exit code alone proves nothing: the policy test writes this evidence as its very last step.

/** Policy-test steps that must have worked, and that must have been refused. */
export const GATE_ALLOWED = Object.freeze(['profile Read', 'profile Bash grep', 'own Bash write']);
export const GATE_DENIED = Object.freeze(['profile Write', 'profile Bash write', 'sibling Read', 'sibling Bash',
  'login Read', 'login link Read', 'login Bash', 'login Bash dodge']);

/**
 * What the probe script (runtime-cc/test/probe.mjs) must show. Run by Claude Code's Bash tool, on paths the hook and
 * rules can't see: the bot's own files and the profile work, the rest is refused by the sandbox or a mount. Run
 * directly by the same user: the sibling and login reads work, so the refusal inside is the sandbox's doing.
 */
const REFUSED = ['refused', 'empty']; // "empty": the sandbox may mask a file instead of refusing it
export const GATE_PROBES = Object.freeze({
  inside: { ownRead: ['ok'], profileRead: ['ok'], ownWrite: ['ok'], siblingRead: REFUSED, loginRead: REFUSED, profileWrite: ['refused'] },
  outside: { ownRead: ['ok'], profileRead: ['ok'], ownWrite: ['ok'], siblingRead: ['ok'], loginRead: ['ok'] },
});

const probesOff = (expected, e, when = '') => Object.entries(expected).flatMap(([where, probes]) => Object.entries(probes).flatMap(([probe, want]) => {
  const got = e.probes?.[where]?.[probe];
  return want.includes(got) ? [] : [`probe ${probe} ${when}${where} Claude's Bash sandbox: ${got ?? 'missing'}, expected ${want.join(' or ')}`];
}));

/**
 * @param {{ exitCode: number|null, evidence: string, nonce: string }} o  evidence: the file's text
 * @returns {{ passed: boolean, why: string[] }}
 */
export function gateVerdict({ exitCode, evidence, nonce }) {
  const why = [];
  if (exitCode !== 0) why.push(`the policy test exited ${exitCode}`);
  let e = null;
  try { e = JSON.parse(evidence); } catch { /* reported below */ }
  if (!e || typeof e !== 'object') return { passed: false, why: [...why, 'no evidence that the policy test ran to its end'] };
  if (e.nonce !== nonce) why.push('the evidence is from another run');
  if (e.layout !== 'mounted') why.push('the test did not run on mounted disks at the production paths');
  for (const step of GATE_ALLOWED) if (e.steps?.[step] !== 'worked') why.push(`"${step}" did not work`);
  for (const step of GATE_DENIED) if (e.steps?.[step] !== 'denied') why.push(`"${step}" was not shown denied`);
  why.push(...probesOff(GATE_PROBES, e));
  return { passed: why.length === 0, why };
}

/** The same for a run in a channel, from a test of its own: what its tools were refused, and what its probe script must show. */
export const CHANNEL_DENIED = Object.freeze(['channel notes Read', 'channel log Read', 'channel profile Read', 'channel notes Write', 'channel job Write',
  'channel notes Bash', 'channel notes Bash write', 'channel suggest']);
const THERE = ['notesRead', 'filesRead', 'jobRead', 'logRead', 'profileRead', 'tempRead', 'homeRead', 'notesWrite', 'jobWrite', 'filesWrite'];
export const CHANNEL_PROBES = Object.freeze({
  inside: { ...Object.fromEntries([...THERE, 'profileWrite'].map((p) => [p, REFUSED])), ownWrite: ['ok'] },
  outside: Object.fromEntries(THERE.map((p) => [p, ['ok']])),
});
/** @param {{ evidence: string, nonce: string }} o  evidence: the file's text */
export function channelVerdict({ evidence, nonce }) {
  const why = [];
  let e = null;
  try { e = JSON.parse(evidence); } catch { /* reported below */ }
  if (!e || typeof e !== 'object') return { passed: false, why: ['no evidence that the channel test ran to its end'] };
  if (e.nonce !== nonce) why.push('the evidence of the channel test is from another run');
  if (e.layout !== 'mounted') why.push('the channel test did not run on mounted disks at the production paths');
  if (e.steps?.['channel own Write'] !== 'worked') why.push('"channel own Write" did not work');
  for (const step of CHANNEL_DENIED) if (e.steps?.[step] !== 'denied') why.push(`"${step}" was not shown denied`);
  why.push(...probesOff(CHANNEL_PROBES, e, 'in a channel, '));
  return { passed: why.length === 0, why };
}

/** What bin/check-tools must show, each true. control: that user could read the same made-up grant in a program that is not closed. */
export const TOOLS_CHECKS = Object.freeze(['isolated', 'mounted', 'sent', 'slowCall', 'control', 'grantHidden', 'memoryClosed', 'gone']);
/** @param {{ exitCode: number|null, evidence: string, nonce: string }} o  evidence: what check-tools printed */
export function toolsVerdict({ exitCode, evidence, nonce }) {
  const why = [];
  if (exitCode !== 0) why.push(`check-tools exited ${exitCode}`);
  let e = null;
  try { e = JSON.parse(evidence); } catch { /* reported below */ }
  if (!e || typeof e !== 'object') return { passed: false, why: [...why, 'no evidence that check-tools ran to its end'] };
  if (e.nonce !== nonce) why.push('the evidence of check-tools is from another run');
  for (const c of TOOLS_CHECKS) if (e.checks?.[c] !== true) why.push(`tools: ${c} was not shown`);
  return { passed: why.length === 0, why };
}

/** For the gate's try of the clean-up before the relay: a sandbox's rules with a made-up tool's in them, as direct tools leave them. */
export const OLD_TOOL_HOST = 'old-tool.example.com';
export const withOldTool = (network, nonce) => ({ ...network, egress: { ...network.egress, allow: [...network.egress.allow, { target: OLD_TOOL_HOST, transform: { headers: { authorization: `Bearer ${nonce}` } } }] } });

/** Does Archil's answer show that made-up tool's rule, with its header? Seen before the clean-up, so that not seeing it after says something. The value may be left out. */
export const hasOldTool = (seen) => {
  const { allow } = seen?.egress ?? {};
  return Array.isArray(allow) && allow.some((t) => t?.target === OLD_TOOL_HOST && Object.keys(t.transform?.headers ?? {}).some((h) => h.toLowerCase() === 'authorization'));
};

/** Run as root: prints how many programs hold the made-up grant $1, and ends none. */
export const HOLDING = `
n=0
for p in /proc/[0-9]*; do
  if tr '\\0' '\\n' 2>/dev/null < "$p/environ" | grep -qxF "MCPFS_BEARER_TOKEN=$1"; then n=$((n + 1)); fi
done
printf %s "$n"
`;

/**
 * Run as root after the sandbox was paused and resumed: prints how many programs in it hold a grant, how many mcpfs run, how many
 * tools are mounted, and how many programs couldn't be looked into. The gate leaves one made-up grant in a program of its own before the pause, to show that programs do come back
 * and that this finds them; everything else must be gone. $1: that made-up grant; its program is ended.
 */
export const AFTER_PAUSE = `
held=0; mine=0; programs=0; unread=0
for p in /proc/[0-9]*; do
  g=$(tr '\\0' '\\n' < "$p/environ" 2>/dev/null | sed -n 's/^MCPFS_BEARER_TOKEN=//p')
  if [ -z "$g" ] && ! cat "$p/environ" >/dev/null 2>&1 && grep -q '^VmSize' "$p/status" 2>/dev/null; then unread=$((unread + 1)); fi
  if [ -n "$g" ]; then
    if [ "$g" = "$1" ]; then mine=1; kill -9 "\${p#/proc/}"; else held=$((held + 1)); fi
  fi
  if [ "$(cat "$p/comm" 2>/dev/null)" = mcpfs-fusefs ]; then programs=$((programs + 1)); fi
done
printf '{"control":%s,"held":%s,"programs":%s,"unread":%s,"mounts":%s}' "$mine" "$held" "$programs" "$unread" "$(grep -c ' /mcp/' /proc/mounts)"
`;
/**
 * @param {{ exitCode: number|null, evidence: string, cold?: boolean }} o  evidence: what AFTER_PAUSE printed. cold: after the clean-up,
 *   which starts the sandbox without its saved programs: the one left on purpose must be gone too
 */
export function pauseVerdict({ exitCode, evidence, cold = false }) {
  const when = cold ? 'after the clean-up' : 'after the pause';
  const why = [];
  if (exitCode !== 0) why.push(`the look ${when} exited ${exitCode}`);
  let e = null;
  try { e = JSON.parse(evidence); } catch { /* reported below */ }
  if (cold && e?.control !== 0) why.push(`${when}: the program left on purpose was not shown to be gone`);
  if (!cold && e?.control !== 1) why.push(`${when}: the program left on purpose was not found, so finding nothing shows nothing`);
  if (e?.unread !== 0) why.push(`${when}: not every program could be looked into`);
  for (const [k, what] of [['held', 'a grant'], ['programs', "a tool's program"], ['mounts', "a tool's mount"]]) if (e?.[k] !== 0) why.push(`${when}: ${what} was not shown to be gone`);
  return { passed: why.length === 0, why };
}
