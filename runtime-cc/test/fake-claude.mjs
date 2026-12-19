// A stand-in for the `claude` CLI in tests: replays a stream-json fixture.
//   node fake-claude.mjs <fixture.jsonl> <args-out.json> [claude args...]
// Fixture lines are stream-json events (written to stdout, "{{SESSION_ID}}" filled in) or directives:
//   {"$fake":"version","v":"2.1.200"}          what `claude --version` reports (default 2.1.346)
//   {"$fake":"stderr","text":"..."}            write to stderr
//   {"$fake":"raw","text":"..."}               write a raw (non-JSON) line to stdout
//   {"$fake":"sleep","ms":N}                   wait (for the time-limit test)
//   {"$fake":"exit","code":N}                  stop now with that exit code
//   {"$fake":"tool","name":"Read","input":{}}  a tool call: runs the PreToolUse hooks from --settings like
//                                              Claude Code does, then (if allowed) really does Read/Write/
//                                              Bash/Glob/Grep, and emits tool_use + tool_result events
//   {"$fake":"say","text":"..."}               an assistant text block; "$system:<regex>" in text is
//                                              replaced by the regex's first group in the system prompt
//   {"$fake":"result", ...fields}              the final result event (permission_denials filled in)
// Unlike the real CLI it never reads ~/.claude unless a tool call that the hooks allowed asks it to.
import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { spawnSync, execSync } from 'node:child_process';
import path from 'node:path';

const [fixture, argsOut, ...argv] = process.argv.slice(2);
if (argv[0] === '--version') {
  // A cold start: `<args file>.vfail` holds how many more times --version fails.
  try {
    const n = Number(readFileSync(`${argsOut}.vfail`, 'utf8'));
    if (n > 0) { writeFileSync(`${argsOut}.vfail`, String(n - 1)); process.exit(1); }
  } catch { /* none */ }
  // A fixture can pretend to be another version: {"$fake":"version","v":"2.1.200"}
  const line = readFileSync(fixture, 'utf8').split('\n').find((l) => l.includes('"version"'));
  console.log(`${line ? JSON.parse(line).v : '2.1.346'} (Claude Code)`);
  process.exit(0);
}
const flag = (name) => {
  const i = argv.indexOf(name);
  return i === -1 ? null : argv[i + 1];
};
const settings = JSON.parse(flag('--settings') ?? '{}');
const system = flag('--append-system-prompt') ?? '';
const sessionId = flag('--resume') ?? flag('--session-id');
const cwd = process.cwd();
writeFileSync(argsOut, JSON.stringify({ argv, cwd, env: process.env }, null, 2));

const out = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
const fill = (v) => JSON.parse(JSON.stringify(v).replaceAll('{{SESSION_ID}}', sessionId));
const fromSystem = (text) =>
  text.replace(/\$system:([^$]+)\$/g, (_, re) => new RegExp(re).exec(system)?.[1] ?? '(not in the system prompt)');
const home = process.env.HOME;
const expand = (p) => (p === '~' || p.startsWith('~/') ? path.join(home, p.slice(1)) : p);

const denials = [];
let turns = 0;
let n = 0;

function hookDecision(name, input, id) {
  for (const entry of settings.hooks?.PreToolUse ?? []) {
    const m = entry.matcher ?? '*';
    if (m !== '*' && m !== '' && !new RegExp(`^(?:${m})$`).test(name)) continue;
    for (const h of entry.hooks ?? []) {
      const payload = { session_id: sessionId, cwd, hook_event_name: 'PreToolUse', permission_mode: 'dontAsk', tool_name: name, tool_input: input, tool_use_id: id };
      const r = spawnSync('/bin/sh', ['-c', h.command], { input: JSON.stringify(payload), encoding: 'utf8', env: process.env, timeout: (h.timeout ?? 600) * 1000 });
      if (r.status === 2) return r.stderr.trim() || 'blocked by hook';
      let parsed;
      try {
        parsed = r.status === 0 && r.stdout.trim() ? JSON.parse(r.stdout) : {};
      } catch {
        parsed = null;
      }
      // Like Claude Code: a hook that can't start, times out, exits other than 0/2 or prints bad JSON has
      // failed; with onFailure "block" that blocks the call, otherwise the call goes on.
      if (r.error || r.status !== 0 || parsed === null) {
        if (h.onFailure === 'block') return 'hook failed (onFailure: block)';
        continue;
      }
      if (parsed.hookSpecificOutput?.permissionDecision === 'deny') return parsed.hookSpecificOutput.permissionDecisionReason;
    }
  }
  return null;
}

function perform(name, input) {
  switch (name) {
    case 'Read':
      return readFileSync(path.resolve(cwd, expand(input.file_path)), 'utf8');
    case 'Write': {
      const p = path.resolve(cwd, expand(input.file_path));
      mkdirSync(path.dirname(p), { recursive: true });
      writeFileSync(p, input.content);
      return `Wrote ${input.file_path}`;
    }
    case 'Bash':
      return execSync(input.command, { cwd, encoding: 'utf8', shell: '/bin/sh', timeout: 5000 });
    case 'Glob':
    case 'Grep': {
      // Enough for tests: list files (Glob) or matching lines (Grep) under a folder, two levels deep.
      const base = path.resolve(cwd, expand(input.path ?? '.'));
      const walk = (d, depth) =>
        readdirSync(d).flatMap((e) => {
          const p = path.join(d, e);
          return statSync(p).isDirectory() ? (depth ? walk(p, depth - 1) : []) : [p];
        });
      const files = walk(base, 2);
      if (name === 'Glob') return files.join('\n');
      return files.flatMap((f) => readFileSync(f, 'utf8').split('\n').filter((l) => l.includes(input.pattern)).map((l) => `${f}:${l}`)).join('\n');
    }
    default:
      return '(fake: not run)';
  }
}

for (const line of readFileSync(fixture, 'utf8').split('\n')) {
  if (!line.trim()) continue;
  const d = fill(JSON.parse(line));
  switch (d.$fake) {
    case 'version':
      break;
    case 'stderr':
      process.stderr.write(d.text + '\n');
      break;
    case 'raw':
      process.stdout.write(d.text + '\n');
      break;
    case 'sleep':
      await new Promise((r) => setTimeout(r, d.ms));
      break;
    case 'exit':
      process.exit(d.code);
      break;
    case 'tool': {
      turns += 1;
      const id = `toolu_fake_${++n}`;
      out({ type: 'assistant', session_id: sessionId, parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'tool_use', id, name: d.name, input: d.input }] } });
      const denied = hookDecision(d.name, d.input, id);
      let content;
      let isError = false;
      if (denied) {
        denials.push({ tool_name: d.name, tool_use_id: id, tool_input: d.input });
        content = `Hook denied this tool call: ${denied}`;
        isError = true;
      } else {
        try {
          content = perform(d.name, d.input);
        } catch (err) {
          content = String(err.message);
          isError = true;
        }
      }
      out({ type: 'user', session_id: sessionId, parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] } });
      break;
    }
    case 'say':
      turns += 1;
      out({ type: 'assistant', session_id: sessionId, parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: fromSystem(d.text) }] } });
      break;
    case 'result': {
      const fields = { ...d };
      delete fields.$fake;
      if (typeof fields.result === 'string') fields.result = fromSystem(fields.result);
      out({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: sessionId,
        num_turns: turns,
        duration_ms: 1234,
        total_cost_usd: 0.0123,
        usage: { input_tokens: 1200, output_tokens: 80, cache_read_input_tokens: 9000, cache_creation_input_tokens: 300 },
        permission_denials: denials,
        ...fields,
      });
      break;
    }
    default:
      out(d);
  }
}
