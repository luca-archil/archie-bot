#!/usr/bin/env node
// Claude Code PreToolUse hook: denies any tool call that would touch the user's Claude login.
//   node guard-hook.js --home <homeDir>     (reads the hook's JSON on stdin)
// File tools: their path fields are resolved against the run's cwd, with "~" as the home and links
// resolved, and denied if inside ~/.claude, equal to ~/.claude.json, or a folder that contains them (so a
// recursive Grep or Glob from "/" can't reach them). Other tools (MCP and future ones): any string that
// starts with "/" or "~" and lands inside those paths is denied. Bash: denied if the command
// text names .claude or a credentials file. Text matching can be dodged in a shell, so for Bash the
// OS-level sandbox (settings.js) is the real boundary; this catches the plain attempts.
// Fails closed: input it can't parse is denied.
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const BASH_RE = /\.claude\b|credentials/i;

// Path fields of Claude Code's built-in file tools. Glob "pattern" and Grep "glob" are path patterns.
const PATH_FIELDS = {
  Read: ['file_path'],
  Edit: ['file_path'],
  MultiEdit: ['file_path'],
  Write: ['file_path'],
  NotebookEdit: ['notebook_path'],
  NotebookRead: ['notebook_path'],
  Glob: ['path', 'pattern'],
  Grep: ['path', 'glob'],
  LS: ['path'],
};
const DEFAULT_PATH = { Glob: '.', Grep: '.', LS: '.' };

/** Resolve links in `p`, or in its longest existing ancestor if `p` doesn't exist yet. */
function real(p) {
  let rest = '';
  let cur = p;
  for (;;) {
    try {
      return path.join(realpathSync(cur), rest);
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return p;
      rest = path.join(path.basename(cur), rest);
      cur = parent;
    }
  }
}

const within = (p, dir) => p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);

/**
 * @param {{ tool_name?: string, tool_input?: object, cwd?: string }} input
 * @param {{ home: string }} opts
 * @returns {string|null} a reason to deny, or null to leave the call to Claude Code's own rules
 */
export function decide(input, { home }) {
  if (!input || typeof input !== 'object' || typeof input.tool_name !== 'string') return 'unreadable hook input';
  const toolInput = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  if (input.tool_name === 'Bash') {
    const cmd = String(toolInput.command ?? '');
    return BASH_RE.test(cmd) ? "commands can't touch the Claude login (~/.claude)" : null;
  }
  const cwd = typeof input.cwd === 'string' && path.isAbsolute(input.cwd) ? input.cwd : '/';
  const targets = [path.join(home, '.claude'), path.join(home, '.claude.json')];
  const protectedPaths = [...new Set(targets.flatMap((t) => [t, real(t)]))];
  const fields = PATH_FIELDS[input.tool_name];
  const expand = (v) => (v === '~' || v.startsWith('~/') ? path.join(home, v.slice(1)) : v);
  let checks; // [value, base folder it is relative to]
  if (fields) {
    const base = typeof toolInput.path === 'string' ? path.resolve(cwd, expand(toolInput.path)) : cwd;
    checks = fields.map((f) => [toolInput[f] ?? (f === 'path' ? DEFAULT_PATH[input.tool_name] : undefined), f === 'path' ? cwd : base]);
    checks = checks.filter(([v]) => v !== undefined);
  } else {
    checks = [...strings(toolInput)].filter((s) => s.startsWith('/') || s.startsWith('~')).map((s) => [s, cwd]);
  }
  for (const [value, base] of checks) {
    if (typeof value !== 'string') return 'unreadable path';
    // Patterns: check the part before the first wildcard; ".." after a wildcard could climb anywhere.
    const [literal, ...wild] = value.split(/[*?[{]/);
    if (wild.length && /(^|\/)\.\.(\/|$)/.test(wild.join('*'))) return 'patterns may not contain ".."';
    // A wildcard inside a name ("~/.cl*") matches from the folder that holds that name.
    const fixed = wild.length && !literal.endsWith('/') ? path.dirname(literal) : literal;
    const abs = path.resolve(base, expand(fixed));
    for (const candidate of new Set([abs, real(abs)])) {
      for (const p of protectedPaths) {
        // A known file tool also may not start at a folder that contains the login.
        if (within(candidate, p) || (fields && within(p, candidate))) return DENIED;
      }
    }
  }
  return null;
}

const DENIED = "that path holds the Claude login (~/.claude); it's off limits";

function* strings(v, depth = 0) {
  if (depth > 4) return;
  if (typeof v === 'string') yield v;
  else if (Array.isArray(v)) for (const x of v) yield* strings(x, depth + 1);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) yield* strings(x, depth + 1);
}

async function main() {
  const i = process.argv.indexOf('--home');
  const home = i > 0 ? process.argv[i + 1] : null;
  let raw = '';
  for await (const chunk of process.stdin) {
    raw += chunk;
    if (raw.length > 5_000_000) break;
  }
  let input = null;
  try {
    input = JSON.parse(raw);
  } catch {
    // denied below
  }
  const reason = home ? decide(input, { home }) : 'guard hook started without --home';
  if (reason) {
    process.stdout.write(
      JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }),
    );
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((err) => {
    process.stderr.write(`guard hook failed: ${err?.message ?? err}\n`);
    process.exit(2); // exit 2 blocks the call
  });
}
