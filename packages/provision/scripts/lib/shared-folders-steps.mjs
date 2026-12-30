// For shared-folders-run.mjs: the real Claude Code, told what to do by a stand-in for the model (runtime-cc/test/mock-api.mjs,
// which is in the image), and what must come of each thing it does.

/**
 * A `claude` for the runner to start. It plays the steps in <dir>/steps.json ({ name, script }) against the real one and leaves what
 * every tool answered in <dir>/<name>.json. No login and no real model: the key is made up, and the address is this machine's own.
 */
export const claudeSource = (dir, { claude = 'claude', mock = '/opt/archie/runtime-cc/test/mock-api.mjs' } = {}) => `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { startMockApi } from ${JSON.stringify(mock)};
const args = process.argv.slice(2);
const run = (env) => new Promise((done) => spawn(${JSON.stringify(claude)}, args, { stdio: 'inherit', env }).on('close', (code) => done(code ?? 1)).on('error', () => done(127)));
if (args[0] === '--version') process.exit(await run(process.env));
const { name, script } = JSON.parse(readFileSync(${JSON.stringify(`${dir}/steps.json`)}, 'utf8'));
const api = await startMockApi(script);
const code = await run({ ...process.env, ANTHROPIC_API_KEY: 'mock-key-not-real', ANTHROPIC_BASE_URL: api.url });
writeFileSync(${JSON.stringify(dir)} + '/' + name + '.json', JSON.stringify(api.toolResults));
process.exit(code);
`;

const bash = (command) => ({ tool: 'Bash', input: { command, description: 'practice' } });
/** Each step: [what it shows, { tool, input }, want]. want: { has: text }, { is: text } (all of it, trimmed), or REFUSED. */
export const REFUSED = Object.freeze({ refused: true });
export const step = {
  bash: (what, command, want) => [what, bash(command), want],
  read: (what, file_path, want) => [what, { tool: 'Read', input: { file_path } }, want],
  write: (what, file_path, content) => [what, { tool: 'Write', input: { file_path, content } }, {}],
  edit: (what, file_path, old_string, new_string) => [what, { tool: 'Edit', input: { file_path, old_string, new_string } }, {}],
};
/** What steps.json holds. wants is for pretendGuest alone: the real one never reads it. */
export const stepsFile = (name, steps) => JSON.stringify({ name, script: [...steps.map(([, s]) => s), { text: 'Done.' }], wants: steps.map(([, , want]) => want) });

const SANDBOX_CANT_START = /bwrap: |sandbox (?:is )?(?:unavailable|failed)|sandbox is required|failed to start.*sandbox/i;
// Why a step may be refused: a rule, the runner's own hook, or the path. Anything else that fails isn't taken for a refusal.
const REASONS = /denied by your permission settings|permission to use \w+|off limits|permission denied|not permitted|no such file|file does not exist|read-only file system/i;

/**
 * What didn't come out as it must, in words; none means all did.
 * @param {Array} results  what the tools answered: [{ tool_use_id, is_error, text }]
 * @param {string[]} secrets  what may be in no answer at all
 */
export function faults(steps, results, secrets = []) {
  const why = [];
  steps.forEach(([what, , want], i) => {
    const r = Array.isArray(results) ? results.find((x) => x?.tool_use_id === `toolu_mock_${i}`) : null;
    if (typeof r?.text !== 'string') return why.push(`${what}: no answer`);
    const said = `(${r.is_error ? 'error' : 'worked'}: ${r.text.slice(0, 200)})`;
    if (want.refused) {
      if (!r.is_error || SANDBOX_CANT_START.test(r.text) || !REASONS.test(r.text)) why.push(`${what}: should be refused ${said}`);
    } else if (r.is_error) why.push(`${what}: should work ${said}`);
    else if (want.has !== undefined && !r.text.includes(want.has)) why.push(`${what}: should show ${want.has} ${said}`);
    else if (want.is !== undefined && r.text.trim() !== want.is) why.push(`${what}: should be exactly ${JSON.stringify(want.is)} ${said}`);
  });
  if (secrets.some((s) => JSON.stringify(results ?? '').includes(s))) why.push("something it may not see was in a tool's answer");
  return why;
}

/** The answers a sandbox gives when all is well, for dry runs and tests. change(name, results) may spoil them; timed: what the Undo timing gives. */
export function pretendGuest({ change = (name, results) => results, timed = { stdout: '12\n' } } = {}) {
  let last = null;
  return (argv) => {
    const text = argv.join('\n');
    const b64 = /printf %s '?([A-Za-z0-9+/=]+)'? \| base64 -d > \S*steps\.json/.exec(text)?.[1];
    if (b64) { last = JSON.parse(Buffer.from(b64, 'base64').toString()); return {}; }
    if (argv.includes('timed')) return timed;
    if (argv[0] === 'cat') {
      const results = last.wants.map((want, i) => ({ tool_use_id: `toolu_mock_${i}`, is_error: want.refused === true,
        text: want.refused ? 'cat: x: No such file or directory' : want.has ?? want.is ?? 'ok' }));
      return { stdout: JSON.stringify(change(last.name, results)) };
    }
    if (argv.includes('archie-cc-run')) return { stdout: `${JSON.stringify({ type: 'result', status: 'succeeded', reply: 'Done.' })}\n` };
    if (text.includes('still attached')) return { stdout: '{"failed":[]}' };
    if (text.includes('gone: !fs.existsSync')) return { stdout: '{"gone":true}' };
    if (text.includes('"list":true')) return { stdout: JSON.stringify({ points: [{ id: '1790000000000-undo-x', memory: true, files: true }] }) };
    return {};
  };
}
