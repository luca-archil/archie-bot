// `claude` inside a sandbox of the end-to-end tests: node fake-claude.mjs <network.json> <control folder> [claude args…]
// It signs in, keeps conversations in HOME and runs the guard hook before each tool, like Claude Code. Its answers
// follow the few requests in `answer` below, and come only from what the app gave it: the system prompt, the stored
// conversation, the disks. Control folder: limit.json { resetsAt } = the plan's limit is reached.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';

const [networkFile, control, ...argv] = process.argv.slice(2);
const HOME = process.env.HOME;
const LOGIN = path.join(HOME, '.claude', '.credentials.json');
const json = (file) => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null);
const save = (file, data) => { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, data); };
const flag = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null);

if (argv[0] === '--version') {
  console.log('2.1.346 (Claude Code)');
  process.exit(0);
}

if (argv[0] === 'auth' && argv[1] === 'login') {
  process.stdout.write('Open https://claude.ai/oauth/authorize?e2e\r\nPaste code: ');
  let typed = '';
  for await (const chunk of process.stdin) {
    typed += chunk;
    if (!/[\r\n]/.test(typed)) continue;
    if (typed.trim() !== 'right-code') { process.stdout.write('\r\nThat code is not right.\r\n'); process.exit(1); }
    save(LOGIN, JSON.stringify({ claudeAiOauth: { accessToken: `e2e-claude-login-${randomBytes(12).toString('hex')}`, expiresAt: Date.now() + 8 * 3_600_000 } }));
    process.stdout.write('\r\nLogin successful.\r\n');
    process.exit(0);
  }
  process.exit(1);
}

const prompt = flag('-p')?.startsWith('--') ? readFileSync(0, 'utf8') : flag('-p'); // an answer to somebody else reads what they wrote
const sessionId = flag('--resume') ?? flag('--session-id') ?? randomUUID();
const system = flag('--append-system-prompt') ?? '';
const settings = JSON.parse(flag('--settings') ?? '{}');
const denials = [];
// What a run was given, for the tests: system prompt, settings, and every flag but the prompt text and session id.
// control/runs.jsonl; nothing reads it but the tests (persona.test.js compares what a persona does not change).
writeFileSync(path.join(control, 'runs.jsonl'), `${JSON.stringify({ cwd: process.cwd(), system, settings, flags: argv.filter((a, i) => a.startsWith('-') && !['-p', '--append-system-prompt', '--settings', '--resume', '--session-id'].includes(a) && argv[i - 1] !== '-p'), env: Object.keys(process.env).sort() })}\n`, { flag: 'a' });
let turns = 0;
const out = (event) => process.stdout.write(`${JSON.stringify({ ...event, session_id: sessionId })}\n`);
const content = (type, block) => out({ type, parent_tool_use_id: null, message: { role: type, content: [block] } });
/** Writes the last line and ends once it is out. */
const end = async (event, code) => { out(event); await new Promise((r) => { process.stdout.write('', r); }); process.exit(code); };
const fail = (result) => end({ type: 'result', subtype: 'success', is_error: true, num_turns: turns, result }, 1);

out({ type: 'system', subtype: 'init', model: 'fake', tools: [] });

if (process.env.ANTHROPIC_API_KEY) {
  // The sandbox never has the key: Archil adds it to the request. This reads it where Archil would.
  const key = json(networkFile)?.egress?.allow?.find((t) => t?.target === 'api.anthropic.com')?.transform?.headers?.['x-api-key'];
  if (!key?.startsWith('sk-ant-') || key.includes('wrong')) await fail('Invalid API key · Fix external API key');
} else if (!process.env.CLAUDE_CODE_OAUTH_TOKEN?.startsWith('e2e-claude-login-') && !existsSync(LOGIN)) await fail('Not logged in · Please run /login');

const limit = json(path.join(control, 'limit.json'));
if (limit) {
  out({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: limit.resetsAt, rateLimitType: 'five_hour' } });
  await fail("You've hit your session limit");
}

/** One tool call. @returns {string|null} its output, or null if the guard said no or it failed */
function tool(name, input) {
  turns += 1;
  const id = `toolu_${randomBytes(6).toString('hex')}`;
  content('assistant', { type: 'tool_use', id, name, input });
  let result;
  let bad = false;
  if (!allowed(name, input, id)) {
    denials.push({ tool_name: name, tool_use_id: id });
    [result, bad] = ['denied', true];
  } else {
    try { result = perform(name, input); } catch (err) { [result, bad] = [err.message, true]; }
  }
  content('user', { type: 'tool_result', tool_use_id: id, content: result, is_error: bad });
  return bad ? null : result;
}
function allowed(name, input, id) {
  const hooks = (settings.hooks?.PreToolUse ?? []).filter((h) => h.matcher === '*' || new RegExp(`^(?:${h.matcher})$`).test(name)).flatMap((h) => h.hooks);
  return hooks.every((h) => {
    const r = spawnSync('/bin/sh', ['-c', h.command], { encoding: 'utf8', input: JSON.stringify({ session_id: sessionId, cwd: process.cwd(), hook_event_name: 'PreToolUse',
      permission_mode: 'dontAsk', tool_name: name, tool_input: input, tool_use_id: id }) });
    if (r.status !== 0) return r.status !== 2 && h.onFailure !== 'block';
    return !r.stdout.trim() || JSON.parse(r.stdout).hookSpecificOutput?.permissionDecision !== 'deny';
  });
}
function perform(name, input) {
  if (name === 'Read') return readFileSync(path.resolve(input.file_path.replace(/^~/, HOME)), 'utf8');
  if (name === 'Write') { save(path.resolve(input.file_path), input.content); return 'written'; }
  const r = spawnSync('/bin/sh', ['-c', input.command], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr || `exit ${r.status}`);
  return r.stdout;
}

const file = (title) => new RegExp(`<file path="[^"]*${title}[^"]*">\\n([\\s\\S]*?)\\n</file>`).exec(system)?.[1] ?? '';
const agents = file('AGENTS\\.md');
const me = /^# (.*)$/m.exec(agents)?.[1] ?? 'a bot without a name';
// Kept by the folder it was made in, and found from any, as Claude Code does.
const projects = path.join(HOME, '.claude', 'projects');
const kept = (existsSync(projects) ? readdirSync(projects) : []).map((d) => path.join(projects, d, `${sessionId}.jsonl`)).find((f) => existsSync(f));
const history = kept ?? path.join(projects, process.cwd().replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`);
if (flag('--resume') && !existsSync(history)) await fail(`No conversation found with session ID: ${sessionId}`);
const before = json(history) ?? [];
const said = /The user wrote:\n([\s\S]*)$/.exec(prompt)?.[1].split('\n\n(archie: you may react')[0].trim() ?? prompt; // the note about reactions is for the bot to read, not part of what was said

async function answer() {
  let m;
  // Somebody who isn't the bot's owner: no tools or folders to use, so it says what it was given.
  if (flag('--system-prompt') && JSON.parse(prompt).chat) { const { chat } = JSON.parse(prompt); return /\?$/.test(chat.at(-1).text) ? `tools "${flag('--tools')}", home ${readdirSync(HOME).length}, ${chat.length} read, last: ${chat.at(-1).text}` : 'PASS'; }
  // With a tool server (archie's relay) it may ask that: one call, as Claude Code makes it.
  if (flag('--mcp-config') && (m = /^use your (\S+) to say (\w+)$/i.exec(JSON.parse(prompt).message.text))) {
    const { url, headers } = json(flag('--mcp-config')).mcpServers[m[1]];
    const r = await fetch(url, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'write_note', arguments: { title: 'said', body: m[2] } } }) });
    const { result } = JSON.parse((await r.text()).replace(/^[^{]*/, ''));
    return !result || result.isError ? "I can't help with that here." : `Linear said: ${result.content[0].text}`;
  }
  if (flag('--system-prompt')) return `${/# You are (.*)/.exec(flag('--system-prompt'))?.[1]} here, tools "${flag('--tools')}", home ${readdirSync(HOME).length}, before ${JSON.parse(prompt).earlier.length}. They said: ${JSON.parse(prompt).message.text}`;
  if (prompt.startsWith('Reply with the single word: ok')) return 'ok';
  if (prompt.includes('\nWoken by a ')) return `${me} woke up: ${prompt.slice(prompt.indexOf('Woken by a '))}`;
  if (said === 'what was said here') return `Here: ${(/^Earlier messages in this .*\n<<<\n([\s\S]*?)\n>>>$/m.exec(prompt)?.[1] ?? 'nothing').replace(/\n/g, ' | ')}`;
  if (said === 'what was said lately') return `Lately: ${(/^What (?:was said with you|you and the user said to each other) lately .*\n<<<\n([\s\S]*?)\n>>>$/m.exec(prompt)?.[1] ?? 'nothing').replace(/\n/g, ' | ').slice(0, 1500)}`;
  if ((m = /^remember that (.+)$/is.exec(said))) {
    const known = file('memory/index\\.md').replace(/^\(empty.*$/m, '').trim();
    return tool('Write', { file_path: 'memory/index.md', content: `${known}\n- ${m[1]}\n`.trimStart() }) ? 'I will remember that.' : 'I could not save that.';
  }
  if (/^what do you remember/i.test(said)) return `I remember: ${file('memory/index\\.md')}`;
  if (/^what is your job/i.test(said)) return `I am ${agents.replace(/^# /, '').replace(/\n+/g, ': ')}`;
  if (/^what do you know about me/i.test(said)) return `About you: ${file('profile/index\\.md') || 'nothing yet'}`;
  if (/^what did I say before/i.test(said)) return `Before this you said: ${before.join(' | ') || 'nothing'}`;
  if ((m = /^open (\S+)$/i.exec(said))) return tool('Read', { file_path: m[1] }) ?? 'I am not allowed to open that.';
  if ((m = /^run: (.+)$/is.exec(said))) return tool('Bash', { command: m[1] }) ?? 'That command did not work.';
  // Where its tools are, only the prompt says. Claude Code's own closing of the other folders isn't played here.
  if ((m = /^use your (\S+) to say (\w+)$/i.exec(said))) {
    const tools = /outside tools the user connected for you are folders in (\S+)\. /.exec(system)?.[1];
    return tools ? tool('Bash', { command: `'${tools}/${m[1]}/tools/echo' --text ${m[2]}` }) ?? 'That tool did not work.' : 'I have no tools.';
  }
  // A reply made as asked, for the reactions: "reply raw: [react: fire]\nhello" gives exactly that (\n is a new line).
  if ((m = /^reply raw: (.+)$/is.exec(said))) return m[1].replaceAll('\\n', '\n');
  if ((m = /^take (\d+) seconds/i.exec(said))) await new Promise((r) => { setTimeout(r, m[1] * 1000); });
  return `${me} here. You said: ${said}`;
}
const text = await answer();
turns += 1;
content('assistant', { type: 'text', text });
if (!argv.includes('--no-session-persistence')) save(history, JSON.stringify([...before, said]));
await end({ type: 'result', subtype: 'success', is_error: false, num_turns: turns, duration_ms: 1, total_cost_usd: 0.01,
  usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, permission_denials: denials, result: text }, 0);
