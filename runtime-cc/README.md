# @archie/runtime-cc (`archie-cc-run`)

One bot run on the user's own Claude login, through the **unmodified Claude Code CLI** (`claude -p`), per
decision 6 of the plan. The worker execs it inside the user's sandbox, as the user's uid:

```
archie-cc-run --bot-dir /mnt/archil/bots/<bot> --user-dir /mnt/archil/user --home-dir /mnt/archil/home \
              --event '{"kind":"message","text":"What is on today?"}' [--resume <session uuid>] \
              [--run-id ID] [--max-turns 25] [--max-ms 600000]
```

It prints `{"type":"text","text":...}` lines as the reply arrives, then one `{"type":"result",...}` line. From
code: `runClaudeCode({ botDir, userDir, homeDir, event, resumeSessionId, limits, onText })`.

## What one run does

1. Opens the bot and profile disks with `@archie/runtime`'s scope (no links followed, whole mounts, Linux only).
2. Creates `runs/<id>/` and writes `event.json` (same format as `@archie/runtime`).
3. Writes the per-bot settings to `<bot>/.claude/settings.json` (through the scope, so a planted link isn't
   followed) and passes the same settings with `--settings`, which overrides the project file's keys.
4. Runs `claude -p "<event>" --output-format stream-json --verbose`, with `--session-id <new uuid>` for a new
   thread or `--resume <id>` for a follow-up, `--max-turns`, `--permission-mode dontAsk`,
   `--setting-sources project`, `--strict-mcp-config`, `--add-dir <profile disk>` and `--append-system-prompt`
   with archie's rules, `AGENTS.md`, `memory/index.md` and `profile/index.md` (20 KB each at most).
   cwd is the bot's disk; HOME is the home disk, where Claude Code keeps its login. Nothing else from the
   runner's environment is passed on except `PATH`, locale and `TERM`.
5. Streams each assistant text block to `onText`, logs every stream-json event to `transcript.jsonl`, and kills
   the process group at the wall-clock limit or when output passes 50 MB (or one line passes 10 MB).
6. Writes `result.json` and returns:

| `status` / `reason` | When | Also |
|---|---|---|
| `succeeded` / `null` | `result` event `success`, not `is_error`, exit 0 | `loginWarning` if Claude Code said the login ends soon |
| `failed` / `max_turns` | `error_max_turns` | |
| `failed` / `timeout` | killed at `limits.maxMs` | |
| `failed` / `usage_limit` | Claude Code's plan-limit message | `limitHit: {kind, resetsAt, resetText}` |
| `failed` / `login_expired` | login expired, revoked or not accepted | `loginExpired: true` |
| `failed` / `error` | anything else (incl. no result, claude missing) | `error` |

Plus `reply` (what to post), `sessionId`, `turns`, `usage` (tokens and `costUsd` as Claude Code reports them) and
`permissionDenials` (tool names and ids). Only the `result` event, exit status and Claude Code's own error text
decide the outcome, never text the model wrote. Claude Code's stderr is used to spot these messages but is
never logged.

## Keeping the login away from the bot

The bot runs as the same uid that owns `~/.claude/.credentials.json`, so several layers apply:

1. **Guard hook** (`src/guard-hook.js`, a PreToolUse hook for every tool): file tools whose path, after `~` and
   links are resolved, is inside `~/.claude`, is `~/.claude.json`, or is a folder containing them, are denied.
   So are Glob patterns with `..` after a wildcard, other tools' absolute paths into them, and Bash commands that
   name `.claude` or `credentials`. Bad input is denied.
2. **Permission deny rules** for Read/Edit/Write on those paths (`~/` and absolute forms), Bash patterns, and
   edits to the bot's `runs/` and `.claude/`. `dontAsk` mode: anything not allowed is denied, never prompted.
   Allowed by default: Read, Glob, Grep, Bash, and Edit/Write inside the bot's disk.
3. **Claude Code's Bash sandbox**: `~/.claude` and `~/.claude.json` unreadable, the credentials file hidden, no
   unsandboxed fallback, and `failIfUnavailable`, so Claude Code won't start without it. On Linux this needs
   `bubblewrap` and `socat` in the user's sandbox image.
4. **Egress allowlist** on the user's sandbox (a later step), so a login that leaked anyway couldn't be sent out.

Bash text matching (layer 1) is easy to dodge in a shell; for Bash the sandbox (layer 3) is the boundary. The
runner itself never opens anything under `~/.claude`: it only passes HOME to Claude Code and names those paths
in rules. Auto-memory is off (`autoMemoryEnabled: false`, `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`), and
non-essential traffic is off.

## Tests

`npm test` uses a fake `claude` (`test/fake-claude.mjs`) that replays `test/fixtures/*.jsonl` and, like Claude
Code, runs the PreToolUse hooks from `--settings` before each tool call. It then really performs allowed calls,
so a hook that let a credentials read through would put the fixture's fake token into the run logs, and the
tests grep for it. The fixtures follow the documented stream-json shapes; they are not recordings from a real
login yet.

The live test runs the real `claude` on your own login: run 1 stores a fact in `memory/`, a fresh-session run 2
uses it, and run 3 checks that attempts on the login file are denied. Linux with bubblewrap and socat, a
signed-in `claude` on `PATH`:

```
ARCHIE_CC_LIVE=1 node --test runtime-cc/test/memory.test.js
```
