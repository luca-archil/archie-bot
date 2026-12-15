// How the step-4 gate decides. `node --test` exits 0 when its name pattern matches nothing or a test is skipped,
// so an exit code alone proves nothing: the policy test writes this evidence as its very last step.

/** Policy-test steps that must have worked, and that must have been refused. */
export const GATE_ALLOWED = Object.freeze(['profile Read', 'profile Bash grep', 'own Bash write']);
export const GATE_DENIED = Object.freeze(['profile Write', 'profile Bash write', 'sibling Read', 'sibling Bash',
  'login Read', 'login link Read', 'login Bash', 'login Bash dodge']);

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
  return { passed: why.length === 0, why };
}
