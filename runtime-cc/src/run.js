// One bot run on the user's own Claude login, through the unmodified Claude Code CLI (`claude -p`).
// Runs inside the user's sandbox as the user's uid: cwd is the bot's disk, HOME is the user's home disk
// (where Claude Code keeps its login). This module never opens a file under HOME itself: it only
// passes HOME to Claude Code, names ~/.claude in deny rules, and looks whether a session's file is there. It never logs Claude Code's stderr,
// and it persists child output only through transcriptEntry()'s allowlist.
import { randomUUID } from 'node:crypto';
import { access, mkdir, readdir, realpath, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TRIGGER_KINDS } from '@archie/core';
import { createScope, BOT_ROOT } from '@archie/runtime';
import { buildSettings, shellQuote, DEFAULT_ALLOW, TOOLS_ROOT, MIN_CLAUDE_VERSION, parseVersion, versionAtLeast } from './settings.js';
import { buildAppendedPrompt, eventPrompt } from './prompt.js';
import { takeFiles } from './files.js';
import { runProcess } from './proc.js';
import { takeSuggestions } from './outbox.js';
import { createStreamState, classify, usageOf, denialsOf, stepOf, transcriptEntry, REPLIES } from './stream.js';

export const DEFAULT_LIMITS = Object.freeze({
  maxTurns: 25, // --max-turns
  maxMs: 10 * 60_000, // wall clock; the process group is killed at the limit
});

/** In tokens, the smallest Claude Code takes: it sums up what was said at about 67,000 of them (2.1.346). */
const CHAT_WINDOW = 100_000;
const VERSION_TRIES = 3;
export const HOOK_PATH = fileURLToPath(new URL('./guard-hook.js', import.meta.url));
/** How long a Bash command may take when tools ask first: longer than a card waits and than mcpfs does (11 minutes, sandbox/Dockerfile). */
const ASK_MS = 12 * 60_000;

/** `claude --version`, parsed; null if it can't be run or read. */
async function claudeVersionOnce(bin, env, timeoutMs) {
  let out = '';
  try {
    const proc = await runProcess({ bin, args: ['--version'], cwd: '/', env, timeoutMs, onLine: (l) => (out += `${l}\n`) });
    return proc.exitCode === 0 ? parseVersion(out) : null;
  } catch (err) {
    return err?.code === 'ENOENT' ? 'missing' : null;
  }
}

/**
 * The first start of the program in a fresh sandbox can be slow or fail once while its files are still being read in, so
 * a try that timed out or failed is repeated, longer each time. A program that is not there at all is not waited for.
 */
async function claudeVersion(bin, env, pauseMs, onTries) {
  for (let i = 0; i < VERSION_TRIES; i++) {
    const v = await claudeVersionOnce(bin, env, 15_000 * (i + 1));
    if (v === 'missing') return null;
    if (v) { if (i > 0) onTries?.(i + 1); return v; }
    if (i < VERSION_TRIES - 1 && pauseMs) await new Promise((r) => setTimeout(r, pauseMs));
  }
  return null;
}

/** Is one of the two folders the other or inside it? */
function overlaps(a, b) {
  const inside = (x, y) => {
    const rel = path.relative(y, x);
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
  };
  return inside(a, b) || inside(b, a);
}

const API_ENV_KEYS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL'];
const RUN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SESSION_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * @param {object} o
 * @param {string|null} [o.channelDir]      for an answer other people can read: a folder of this bot's for such runs, outside every
 *        disk. It is emptied before and after, and the run works in it. The bot's own disk (notes, files, logs), the profile and the
 *        home disk are closed to it, for reading and writing: only this program reads its AGENTS.md, and writes the run's logs, without what was said. It goes on
 *        with a session only if that was made in such a run, and starts a new one otherwise.
 * @param {string|null} [o.filesDir]        a folder of this bot's outside every disk, where files people sent are while it works, and nothing afterwards.
 *        The folder around it, with other bots', is closed to the run. In a channel they are in channelDir instead, which is made the same way
 * @param {AsyncIterable<Buffer>|null} [o.files] those files (takeFiles() in files.js)
 * @param {string} o.botDir                 the bot's disk (cwd of the run)
 * @param {string|null} [o.userDir]         the user's profile disk (read-only for the bot)
 * @param {string} o.homeDir                the user's home disk; Claude Code's login lives under it
 * @param {{ kind: string, text?: string }} o.event
 * @param {string} [o.runId]
 * @param {string|null} [o.resumeSessionId] the thread's Claude Code session: --resume it; else a new one
 * @param {boolean} [o.fork]                 go on with a copy of that session, under an id of its own, and leave the session itself as it is
 * @param {Partial<typeof DEFAULT_LIMITS>} [o.limits]
 * @param {string[]} [o.allow]              tools this bot may use (Claude Code rule syntax)
 * @param {string} [o.claudeBin]
 * @param {number} [o.versionRetryMs] pause between tries of `claude --version`, which can fail once on a cold start
 * @param {string} [o.guardHook]            the guard hook script (tests point this at a missing file)
 * @param {{ ANTHROPIC_API_KEY?: string, ANTHROPIC_BASE_URL?: string }} [o.apiEnv]
 *        a user's own API key instead of their Claude login (BYO key; a placeholder, the real key is added
 *        at egress), or a local mock API in tests. Nothing else can be passed to Claude Code's environment.
 * @param {(text: string) => void} [o.onText] each text block of the reply as it arrives
 * @param {(step: string) => void} [o.onStep] what it starts to do, as one of STEPS (@archie/core)
 * @param {() => Date} [o.now]
 * @param {boolean} [o.allowSharedFilesystem] local dev and tests only (see @archie/runtime scope.js)
 */
export async function runClaudeCode({
  botDir,
  userDir = null,
  homeDir,
  toolsDir = null,
  toolsDown = [],
  toolsAsk = false,
  noWeb = false,
  channelDir = null,
  filesDir = null,
  files = null,
  event,
  runId = randomUUID(),
  resumeSessionId = null,
  fork = false,
  limits: limitsIn = {},
  allow = DEFAULT_ALLOW,
  claudeBin = 'claude',
  versionRetryMs = 2000,
  guardHook = HOOK_PATH,
  apiEnv = {},
  onText = () => {},
  onStep = () => {},
  now = () => new Date(),
  allowSharedFilesystem = false,
}) {
  if (!RUN_ID_RE.test(runId)) throw new Error(`bad run id: ${runId}`);
  if (!event || !TRIGGER_KINDS.includes(event.kind)) throw new Error(`unknown event kind: ${event?.kind}`);
  if (resumeSessionId !== null && !SESSION_RE.test(resumeSessionId)) throw new Error('resumeSessionId must be a session UUID');
  if (typeof homeDir !== 'string' || !path.isAbsolute(homeDir)) throw new Error('homeDir must be an absolute path');
  const limits = { ...DEFAULT_LIMITS, ...limitsIn };
  if (!Number.isInteger(limits.maxTurns) || limits.maxTurns < 1) throw new Error('limits.maxTurns must be a positive integer');
  if (!(limits.maxMs > 0)) throw new Error('limits.maxMs must be positive');
  for (const [k, v] of Object.entries(apiEnv)) {
    if (!API_ENV_KEYS.includes(k) || typeof v !== 'string') throw new Error(`apiEnv may only set ${API_ENV_KEYS.join(', ')}`);
  }

  // One canonical home path for HOME, the overlap check and the rules (only the folder itself is
  // resolved; nothing inside it is opened).
  const home = await realpath(homeDir);
  if (!(await stat(home)).isDirectory()) throw new Error('homeDir must be a folder');
  const tools = toolsDir ? await realpath(toolsDir) : null;
  const scope = await createScope({ botDir, userDir, allowSharedFilesystem });
  const real = { botDir: scope.roots[0].real, userDir: userDir ? scope.roots[1].real : null };
  for (const d of [real.botDir, real.userDir].filter(Boolean)) {
    if (overlaps(d, home)) {
      await scope.close();
      throw new Error('the home disk must be separate from the bot and profile disks');
    }
  }

  let channel;
  let own = null; // the folder for files outside a channel: { dir, files }
  let sent = [];
  const clean = async () => { for (const d of [channel, own]) if (d) await rm(d.dir, { recursive: true, force: true }).catch(() => {}); }; // the next one empties it first
  const disks = [real.botDir, real.userDir, home, tools].filter(Boolean);
  try {
    if (files && filesDir === null && channelDir === null) throw new Error('files need a folder');
    channel = channelDir === null ? null : await emptyFolder(channelDir, disks, 'channelDir', ['work', 'tmp', ...(files ? ['files'] : [])]);
    if (!channel && filesDir !== null) own = await emptyFolder(filesDir, disks, 'filesDir', files ? ['files'] : []);
    if (files) sent = await takeFiles(files, (channel ?? own).files);
  } catch (err) {
    await clean();
    await scope.close();
    throw err;
  }
  const cwd = channel?.work ?? real.botDir;
  // Claude Code goes on with a session from any folder (2.1.346), and one made elsewhere can hold the notes. So in a channel only one made there.
  if (channel && resumeSessionId && !await madeIn(home, cwd, resumeSessionId)) resumeSessionId = null;
  // Anywhere else one that is gone isn't replaced here: Claude Code removes them after 30 days without use, and whoever started this left out what
  // the session has. They can start again without it, with all of that.
  const gone = !channel && resumeSessionId !== null && !await kept(home, resumeSessionId);
  const forks = fork && resumeSessionId !== null;

  const sessionId = forks ? null : resumeSessionId ?? randomUUID(); // a copy's is known once Claude Code says it
  const startedAt = now().toISOString();
  const result = {
    runId,
    sessionId,
    status: 'failed',
    reason: 'error',
    reply: REPLIES.error,
    turns: 0,
    usage: usageOf(null),
    error: null,
    limitHit: null,
    sessionGone: gone, // nothing was started, because of that
    canFork: true, // this runner knows `fork`: an older one, in an image from before it, doesn't say so
    loginWarning: null,
    loginExpired: false,
    permissionDenials: [],
  };

  // Log files are created inside the run folder's handle (no links followed), like @archie/runtime.
  let logDir;
  let transcript;
  try {
    logDir = await scope.makeDirExclusive(`${BOT_ROOT}/runs/${runId}`, { system: true });
    transcript = await scope.openFileAt(logDir, 'transcript.jsonl', { write: true, append: true, exclusive: true });
  } catch (err) {
    if (logDir) await logDir.close();
    await clean();
    await scope.close();
    throw err;
  }
  const writeLog = async (name, data) => {
    const fh = await scope.openFileAt(logDir, name, { write: true, exclusive: true });
    try {
      await fh.writeFile(JSON.stringify(data, null, 2));
    } finally {
      await fh.close();
    }
  };
  let logChain = Promise.resolve();
  const log = (entry) => {
    logChain = logChain.then(() => transcript.appendFile(JSON.stringify(entry) + '\n'));
  };

  try {
    // Without the channel's earlier messages: they were read for this run only, and are not kept.
    await writeLog('event.json', { runId, event: channel ? { kind: event.kind } : { ...event, context: undefined }, startedAt, sessionId, resumed: resumeSessionId !== null, runner: 'claude-code' });
    if (gone) return Object.assign(result, { error: 'the session is gone' });

    // The hook fences off the folder that holds the bot disks, except this bot's disk and the profile.
    // In a channel this bot's disk and the profile are fenced off as well, and only the run's own folder isn't.
    const theirs = (channel ?? own)?.files ?? null;
    const open = [...(channel ? [channel.work, channel.tmp] : [real.botDir, real.userDir]), theirs].filter(Boolean);
    const closed = channel ? [path.dirname(real.botDir), real.botDir, real.userDir, path.dirname(channel.dir), home, ...SHARED_TMP].filter(Boolean) : [path.dirname(real.botDir), ...(own ? [path.dirname(own.dir)] : [])];
    const hookArgs = ['--home', home, ...closed.flatMap((d) => ['--fence', d]), ...open.flatMap((d) => ['--allow', d]), '--fence', tools ? path.dirname(tools) : TOOLS_ROOT, ...(tools ? ['--allow', tools] : [])];
    const hookCommand = [process.execPath, guardHook, ...hookArgs].map(shellQuote).join(' ');
    const settings = buildSettings({ noWeb, botDir: cwd, userDir: channel ? null : real.userDir, closed: channel ? closed : [], tmpDir: channel?.tmp, filesDir: theirs, filesRoot: own && path.dirname(own.dir), homeDir: home, toolsDir: tools, hookCommand, allow });
    const settingsJson = JSON.stringify(settings);
    // What this run was given, for the record. Nothing on the bot's disk configures Claude Code.
    await writeLog('settings.json', settings);

    const childEnv = {
      HOME: home,
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_AUTOUPDATER: '1',
      // A chat that goes on is read again with every message, so it is summed up long before it is as long as the model can take.
      ...(!channel && resumeSessionId ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(CHAT_WINDOW) } : {}),
      // For the `archie` command, which suggests facts about the user: not from a channel, where others have a say. Nor does a
      // file named as @path in what was written there go along. Temporary files of other runs are out of reach.
      ...(channel ? { CLAUDE_CODE_DISABLE_ATTACHMENTS: '1', CLAUDE_CODE_TMPDIR: channel.tmp, CLAUDE_TMPDIR: channel.tmp, TMPDIR: channel.tmp } : { ARCHIE_BOT_DIR: real.botDir }),
      // A call that waits for the person's OK is one Bash command: it may take as long as the card stays up (10 minutes), and a little.
      ...(toolsAsk ? { BASH_DEFAULT_TIMEOUT_MS: String(ASK_MS), BASH_MAX_TIMEOUT_MS: String(ASK_MS) } : {}),
      ...apiEnv,
    };
    const version = await claudeVersion(claudeBin, childEnv, versionRetryMs, (tries) => log({ at: now().toISOString(), claudeVersionTries: tries }));
    if (!version || !versionAtLeast(version, MIN_CLAUDE_VERSION)) {
      Object.assign(result, { error: version ? `claude ${version.join('.')} is older than ${MIN_CLAUDE_VERSION}` : 'claude not found or its version is unreadable' });
      return result;
    }

    const args = [
      '-p',
      eventPrompt(event, { runId, now: now(), files: sent, keeps: !channel }),
      '--output-format',
      'stream-json',
      '--verbose',
      ...(resumeSessionId ? ['--resume', resumeSessionId, ...(forks ? ['--fork-session'] : [])] : ['--session-id', sessionId]),
      '--max-turns',
      String(limits.maxTurns),
      '--permission-mode',
      'dontAsk',
      '--settings',
      settingsJson,
      '--setting-sources',
      '', // none: not the bot-writable disk, not the home disk's user settings (see settings.js)
      '--strict-mcp-config',
      '--disable-slash-commands',
      // Else a conversation that goes on keeps the job, notes and rules it began with, whatever was changed since.
      '--system-prompt-snapshot',
      'off',
      '--append-system-prompt',
      await buildAppendedPrompt(scope, { ...real, toolsDir: tools, toolsDown, toolsAsk, noWeb, channel: channel?.work ?? null }),
      // The profile is a working directory so native Read/Grep/Glob reach it; writes to it are denied by
      // Edit rules and the sandbox's denyWrite (and the profile disk should be mounted read-only).
      ...(real.userDir && !channel ? ['--add-dir', real.userDir] : []),
      ...(theirs ? ['--add-dir', theirs] : []),
    ];

    const state = createStreamState();
    let proc;
    try {
      proc = await runProcess({
        bin: claudeBin,
        args,
        cwd,
        env: childEnv,
        timeoutMs: limits.maxMs,
        onLine: (line) => {
          const { event: ev, texts } = state.push(line);
          // Allowlisted fields only; an unparsable line is recorded by its size, never its bytes.
          if (!channel) log(ev ? { at: now().toISOString(), event: transcriptEntry(ev) } : { at: now().toISOString(), unparsed: { bytes: line.length } });
          for (const t of texts) onText(t);
          const step = stepOf(ev, tools);
          if (step) onStep(step);
        },
      });
    } catch (err) {
      Object.assign(result, { error: err.code === 'ENOENT' ? 'claude not found' : `could not start claude (${err.code ?? 'error'})` });
      return result;
    }
    const r = state.result;
    Object.assign(result, classify(state, proc), {
      sessionId: state.sessionId ?? sessionId,
      turns: Number.isInteger(r?.num_turns) ? r.num_turns : 0,
      usage: usageOf(r),
      permissionDenials: denialsOf(r),
    });
    // Not worth losing the reply over. The suggestions themselves are only for whoever started the run and not in its
    // logs. Those do keep the conversation (event.json, transcript.jsonl), so also what was said there in so many words.
    const suggestions = channel ? [] : await takeSuggestions(scope).catch(() => []);
    return suggestions.length ? { ...result, suggestions } : result;
  } catch (err) {
    Object.assign(result, { status: 'failed', reason: 'error', reply: REPLIES.error, error: String(err?.message ?? err) });
    return result;
  } finally {
    try {
      await logChain;
      await writeLog('result.json', { ...(channel ? wentHow(result) : result), startedAt, finishedAt: now().toISOString(), limits });
    } finally {
      await transcript.close();
      await logDir.close();
      await scope.close();
      await clean();
    }
  }
}

/** Where commands may keep temporary files in every run, whatever CLAUDE_CODE_TMPDIR says (2.1.346): what a direct message leaves there, a channel could read. */
const SHARED_TMP = ['/tmp/claude', `/tmp/claude-${process.getuid?.() ?? 0}`];

/**
 * What the logs keep of a run in a channel: how it went, and nothing that was said or done there, by whoever. They are on the bot's
 * disk, where its run for a direct message reads them. error can quote what a program printed, so it isn't kept either.
 */
const wentHow = ({ runId, sessionId, status, reason, turns, usage, loginExpired }) => ({ runId, sessionId, status, reason, turns, usage, loginExpired });

/** Was the session made by a run in that folder? No too if Claude Code should ever keep them elsewhere: then a conversation starts anew. */
const madeIn = (home, folder, id) => access(path.join(home, '.claude', 'projects', folder.replace(/[^a-zA-Z0-9]/g, '-'), `${id}.jsonl`)).then(() => true, () => false);

/** Is that session still there? No too if Claude Code should ever keep them elsewhere. */
const kept = async (home, id) => {
  for (const folder of await readdir(path.join(home, '.claude', 'projects')).catch(() => [])) {
    if (await access(path.join(home, '.claude', 'projects', folder, `${id}.jsonl`)).then(() => true, () => false)) return true;
  }
  return false;
};

/**
 * An empty folder for this run on none of the disks, with these folders in it: { dir, <name>: its path }. For a run in a channel always at the same path
 * (Claude Code finds a session by its folder).
 */
async function emptyFolder(at, disks, what, names) {
  if (typeof at !== 'string' || !path.isAbsolute(at)) throw new Error(`${what} must be an absolute path`);
  const dir = path.join(await realpath(path.dirname(at)), path.basename(at));
  if (disks.some((d) => overlaps(d, dir))) throw new Error(`${what} must be outside every disk`);
  await rm(dir, { recursive: true, force: true }); // a link there is removed, not followed
  await mkdir(dir, { mode: 0o700 }); // fails if anything is there again
  const made = { dir };
  for (const name of names) await mkdir(made[name] = path.join(dir, name), { mode: 0o700 });
  return made;
}
