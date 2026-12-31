// The Claude Code settings one bot run gets, passed with --settings. The run uses --setting-sources ""
// (no user, project or local settings): nothing on the bot's disk (.claude/settings*.json, .mcp.json,
// their hooks, env block or apiKeyHelper) and nothing in the home disk's ~/.claude/settings.json (whose
// sandbox exclusions would merge with ours) is loaded. Only these settings and the operator's managed
// settings apply. The login still comes from the home disk: it is not a setting.
// --disable-slash-commands keeps project skills and commands out as well.
//
// Layers that keep the user's Claude login (~/.claude/.credentials.json) and other disks away from the bot:
// 1. Our PreToolUse guard hook (guard-hook.js), with onFailure "block": a hook that can't start, times
//    out or fails blocks the call. It denies file tools on ~/.claude and ~/.claude.json (links resolved),
//    file-tool paths on sibling disks (the folder holding the bot's disk, except the bot's own disk and the
//    profile), and Bash commands that name the login.
// 2. Permission rules: dontAsk mode; Read and Edit denies for the login (Read and Edit rules are the
//    ones Claude Code matches; Edit covers Write), edits only inside the bot's disk, and none to runs/,
//    .claude/ or the profile.
// 3. Claude Code's Bash sandbox: reads of the folder holding the bot disks denied except this bot's disk
//    and the profile, reads outside the working directories blocked (blockReadsOutsideWorkingDirectories;
//    the profile is a working directory through --add-dir so native Read/Grep/Glob reach it), the login
//    unreadable, writes only to the bot's disk minus runs/ and .claude/ (the profile is denyWrite even
//    though --add-dir would make it writable), no excluded commands, no unsandboxed fallback, refuse to
//    start without the sandbox.
//    The same goes for outside tools: the folder with every bot's is closed, except this bot's own.
// In a channel (run.js channelDir) the run has a folder of its own instead, and the same three layers close the bot's
// whole disk and the profile to it.
// Files people sent are in a folder on no disk that only this run can read and none can write; where other bots' are is closed to every run.
// 4. (Not here) the sandbox's egress allowlist, set up with the user's sandbox in a later step.
import path from 'node:path';

// WebSearch runs at Anthropic, over the same address as the model: the sandbox needs no other.
// Edit(path) rules cover Write too. Edits only inside the bot's own disk (the cwd).
/** Where tools are mounted. Always closed, also for a bot without any: another bot's can appear while it runs. */
export const TOOLS_ROOT = '/mcp';
export const DEFAULT_ALLOW = Object.freeze(['Read', 'Glob', 'Grep', 'Edit(./**)', 'Bash', 'WebSearch']);
/** What a bot loses whose owner turned the web off for it. The sandbox reaches no website anyway. */
const WEB_TOOLS = ['WebSearch', 'WebFetch'];

// Settings that need these Claude Code versions: hook onFailure (2.1.295), sign-in token files hidden
// from sandboxed commands (2.1.341), blockReadsOutsideWorkingDirectories (2.1.257).
export const MIN_CLAUDE_VERSION = '2.1.341';

const holds = (dir, p) => p === dir || p.startsWith(`${dir}/`);

/** Single-quote a string for sh. */
export function shellQuote(s) {
  return `'${String(s).replaceAll("'", `'\\''`)}'`;
}

/**
 * @param {object} o
 * @param {string} o.botDir        real path of the bot's disk (the run's cwd)
 * @param {string|null} [o.userDir] real path of the profile disk (read-only for the bot)
 * @param {string} o.homeDir       canonical path of the user's home disk (holds ~/.claude)
 * @param {string|null} [o.toolsDir] real path of the folder with this bot's outside tools (mcpfs mounts). The folder
 *   around it holds every bot's, and is closed but for this one
 * @param {string[]} [o.closed]  more folders that may be neither read nor written: in a channel the bot's own disk and the profile. botDir is then the run's own folder
 * @param {string|null} [o.filesDir] files people sent, for this run: to be read only
 * @param {string|null} [o.filesRoot] where every bot's are, closed but for filesDir
 * @param {string|null} [o.tmpDir] where such a run keeps temporary files
 * @param {string} o.hookCommand   shell command that runs guard-hook.js
 * @param {string[]} [o.allow]     tools this bot may use (Claude Code rule syntax)
 */
export function buildSettings({ botDir, userDir = null, homeDir, toolsDir = null, closed = [], tmpDir = null, filesDir = null, filesRoot = null, noWeb = false, hookCommand, allow = DEFAULT_ALLOW }) {
  const fence = path.dirname(botDir); // the folder holding the bot disks
  const loginDir = path.join(homeDir, '.claude');
  const accountFile = path.join(homeDir, '.claude.json');
  // Rule paths: "~/x" is home-relative, "//x" absolute, "./x" relative to the cwd.
  const abs = (p) => `/${p}`;
  const fileRules = (p) => [`Read(${p})`, `Edit(${p})`];
  return {
    permissions: {
      defaultMode: 'dontAsk', // anything not allowed below is denied, never prompted
      allow: allow.filter((tool) => !noWeb || !WEB_TOOLS.includes(tool)),
      deny: [
        ...(noWeb ? WEB_TOOLS : []), // a denied tool isn't even offered
        ...fileRules('~/.claude/**'),
        ...fileRules(abs(`${loginDir}/**`)),
        ...fileRules('~/.claude.json'),
        ...fileRules(abs(accountFile)),
        'Bash(*.claude/*)',
        'Bash(*.credentials.json*)',
        'Edit(./runs/**)',
        'Edit(./.claude/**)',
        ...(userDir ? [`Edit(${abs(`${userDir}/**`)})`] : []),
        ...(filesDir ? [`Edit(${abs(`${filesDir}/**`)})`] : []),
        ...closed.filter((d) => !holds(d, botDir)).flatMap((d) => fileRules(abs(`${d}/**`))),
      ],
      blockReadsOutsideWorkingDirectories: true,
    },
    hooks: {
      PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: hookCommand, timeout: 30, onFailure: 'block' }] }],
    },
    disableAllHooks: false, // our hook must run; --settings overrides any user-level value
    disableSkillShellExecution: true,
    autoMemoryEnabled: false, // memory lives in the bot's memory/ folder, not under ~/.claude
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: true,
      excludedCommands: [],
      filesystem: {
        disabled: false,
        denyRead: [loginDir, accountFile, fence, ...closed, ...(filesRoot ? [filesRoot] : []), toolsDir ? path.dirname(toolsDir) : TOOLS_ROOT],
        allowRead: [botDir, ...(tmpDir ? [tmpDir] : []), ...(filesDir ? [filesDir] : []), ...(userDir ? [userDir] : []), ...(toolsDir ? [toolsDir] : [])],
        denyWrite: [path.join(botDir, 'runs'), path.join(botDir, '.claude'), ...(filesRoot ? [filesRoot] : filesDir ? [filesDir] : []), ...(userDir ? [userDir] : []), ...closed.filter((d) => !holds(d, botDir))],
      },
      credentials: { files: [{ path: path.join(loginDir, '.credentials.json'), mode: 'deny' }] },
    },
  };
}

/** "2.1.346 (Claude Code)" -> [2, 1, 346], or null. */
export function parseVersion(text) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(text ?? ''));
  return m ? m.slice(1).map(Number) : null;
}

export function versionAtLeast(v, min) {
  const want = parseVersion(min);
  for (let i = 0; i < 3; i += 1) if (v[i] !== want[i]) return v[i] > want[i];
  return true;
}
