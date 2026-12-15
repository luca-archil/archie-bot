// The per-bot Claude Code settings a run gets. Written to <bot>/.claude/settings.json and passed again
// with --settings (flag-level settings override the same keys in the project file, and deny lists merge),
// so a bot that edits its own settings file mid-run can't drop the rules below.
//
// Layers that keep the user's Claude login (~/.claude/.credentials.json) away from the bot:
// 1. Our PreToolUse guard hook (guard-hook.js): denies file tools on ~/.claude and ~/.claude.json, after
//    resolving links, and Bash commands that name them. Deterministic and tested.
// 2. Claude Code permission deny rules for the same paths (home-relative and absolute forms).
// 3. Claude Code's Bash sandbox: reads of ~/.claude denied at the OS level, the credentials file hidden,
//    no fallback to unsandboxed Bash, and Claude Code refuses to start if the sandbox is unavailable.
// 4. (Not here) the sandbox's egress allowlist, set up with the user's sandbox in a later step.
import path from 'node:path';

// Edits only inside the bot's own disk (the cwd); the profile and everything else are read-only.
export const DEFAULT_ALLOW = Object.freeze(['Read', 'Glob', 'Grep', 'Edit(./**)', 'Write(./**)', 'Bash']);

/** Single-quote a string for sh. */
export function shellQuote(s) {
  return `'${String(s).replaceAll("'", `'\\''`)}'`;
}

/**
 * @param {object} o
 * @param {string} o.botDir      real path of the bot's disk (the run's cwd)
 * @param {string} o.homeDir     the user's home disk (holds ~/.claude, written by Claude Code itself)
 * @param {string} o.hookCommand shell command that runs guard-hook.js for this home
 * @param {string[]} [o.allow]   tools this bot may use (Claude Code rule syntax)
 */
export function buildSettings({ botDir, homeDir, hookCommand, allow = DEFAULT_ALLOW }) {
  const loginDir = path.join(homeDir, '.claude');
  const accountFile = path.join(homeDir, '.claude.json');
  // Claude Code rule paths: "~/x" is home-relative, "//x" is an absolute path, "./x" is the cwd.
  const abs = (p) => `/${p}`;
  const fileRules = (p) => [`Read(${p})`, `Edit(${p})`, `Write(${p})`];
  return {
    permissions: {
      defaultMode: 'dontAsk', // anything not allowed below is denied, never prompted
      allow: [...allow],
      deny: [
        ...fileRules('~/.claude/**'),
        ...fileRules(abs(`${loginDir}/**`)),
        ...fileRules('~/.claude.json'),
        ...fileRules(abs(accountFile)),
        'Bash(*.claude/*)',
        'Bash(*.credentials.json*)',
        // The bot can read its run logs and settings but not change them.
        'Edit(./runs/**)',
        'Write(./runs/**)',
        'Edit(./.claude/**)',
        'Write(./.claude/**)',
      ],
    },
    hooks: {
      PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: hookCommand }] }],
    },
    disableAllHooks: false,
    autoMemoryEnabled: false, // memory lives in the bot's memory/ folder, not under ~/.claude
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: true,
      filesystem: {
        denyRead: [loginDir, accountFile],
        denyWrite: [path.join(botDir, 'runs'), path.join(botDir, '.claude')],
      },
      credentials: { files: [{ path: path.join(loginDir, '.credentials.json'), mode: 'deny' }] },
    },
  };
}
