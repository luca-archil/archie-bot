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

1. Resolves the home disk once (that path is used for HOME, the checks and the rules; nothing inside it is
   opened) and opens the bot and profile disks with `@archie/runtime`'s scope (no links followed, whole mounts,
   Linux only). The home disk must not overlap them.
2. Creates `runs/<id>/` and writes `event.json` (same format as `@archie/runtime`) and `settings.json` (a record of
   the settings this run got).
3. Checks `claude --version` against `MIN_CLAUDE_VERSION` (2.1.341; the settings below need it).
4. Runs `claude -p "<event>" --output-format stream-json --verbose`, with `--session-id <new uuid>` for a new
   thread or `--resume <id>` for a follow-up, plus `--max-turns`, `--permission-mode dontAsk`,
   `--settings <runner-built settings>`, `--setting-sources ""` (no user, project or local settings),
   `--strict-mcp-config`, `--disable-slash-commands`, `--add-dir <profile>` and `--append-system-prompt` with archie's rules, `AGENTS.md`, `memory/index.md`
   and `profile/index.md` (`AGENTS.md` whole, as long as its owner can save it; the other two 20 KB each at most). cwd is the bot's disk; HOME is the home disk, where Claude Code
   keeps its login. Nothing else from the runner's environment is passed on except `PATH`, locale and `TERM`.
   **Only the runner configures Claude Code:** project settings, `.mcp.json`, skills and commands on the
   bot-writable disk aren't loaded. Neither is `~/.claude/settings.json` on the home disk, whose sandbox
   exclusions would otherwise merge with ours. Both are checked against the real binary in CI. The login
   still comes from the home disk (it isn't a setting), and operator-managed settings still apply.
5. Streams each assistant text block to `onText`, and kills the process group at the wall-clock limit or when
   output passes 50 MB (or one line passes 10 MB).
6. Logs the stream to `transcript.jsonl` **through an allowlist** (`transcriptEntry`): event types, model and
   version, assistant text, tool names and ids, tool results as `{tool_use_id, is_error, bytes}`, rate-limit
   status, and the result's numbers. Tool inputs, tool results, thinking, hook output, raw lines and stderr are
   never written.
7. Writes `result.json` and returns:

| `status` / `reason` | When | Also |
|---|---|---|
| `succeeded` / `null` | `result` event `success`, not `is_error`, exit 0 | `loginWarning: {expiresIn}` if Claude Code's stderr said the login ends soon |
| `failed` / `max_turns` | `error_max_turns` | |
| `failed` / `timeout` | killed at `limits.maxMs` | |
| `failed` / `usage_limit` | a `rejected` `rate_limit_event`, or Claude Code's plan-limit message | `limitHit: {kind, resetsAt, resetText}`: `resetsAt` only from a validated epoch, and `resetText` rebuilt from a parsed time ("Mon 9:30am (Europe/Rome)"), else null |
| `failed` / `throttled` | a 429 / overloaded retry and no quota rejection | |
| `failed` / `login_expired` | `authentication_failed`, or a login expired / revoked / not accepted / not logged in message | `loginExpired: true` |
| `failed` / `sandbox_unavailable` | Claude Code refused to start without its sandbox (bubblewrap/socat missing) | |
| `failed` / `error` | anything else (incl. no result, claude missing or too old) | `error` (a fixed message) |

Plus `reply` (what to post), `sessionId`, `turns`, `usage` (tokens and `costUsd` as Claude Code reports them) and
`permissionDenials` (tool names and ids). Only the `result` event, structured events, the exit status and Claude
Code's own error text decide the outcome, never text the model wrote. `error` and the other fields are fixed
messages or bounded values, never raw child output.

## A channel

With `--channel-dir DIR` (other people can read the answer) the run works in `DIR/work`, an empty folder outside every disk that is
removed afterwards. The bot's whole disk, the profile, the home disk and the temporary folder Claude Code shares between runs are
closed to it for reading and writing, in the same three layers as below. The prompt has `AGENTS.md`, but no notes and no profile.
Its logs in `runs/` keep how the run went, without the message, the steps and the reply: a run for a direct message can read them.
`--resume` is followed only for a session made in that folder; otherwise a new one starts, and the result has its id.

## Keeping the login and other disks away from the bot

The bot runs as the same uid that owns `~/.claude/.credentials.json`, so several layers apply:

1. **Guard hook** (`src/guard-hook.js`), a PreToolUse hook for every tool with `onFailure: "block"`, so a hook that
   can't start, times out or fails blocks the call. It denies:
   - file tools whose path (after `~` and links are resolved) is inside `~/.claude`, is `~/.claude.json`, or is a
     folder containing them;
   - file-tool paths inside the folder that holds the bot disks, other than this bot's disk and the profile
     (other bots' disks), or a folder above it;
   - Glob patterns with `..` after a wildcard, and other tools' absolute paths into the above;
   - Bash commands that name `.claude` or `credentials`.

   Unreadable input is denied.
2. **Permission rules**, in `dontAsk` mode, so anything not allowed is denied, never prompted:
   - Read and Edit deny rules on the login paths, in both `~/` and absolute form. Claude Code matches only Read
     and Edit rules, and Edit covers Write.
   - Edits are allowed only inside the bot's disk, never to its `runs/` or `.claude/`, and never to the profile.
   - Allowed by default: Read, Glob, Grep, Bash, and `Edit(./**)`.
3. **Claude Code's Bash sandbox**:
   - no excluded commands, and filesystem isolation explicitly on;
   - reads of the folder holding the bot disks are denied, except this bot's disk and the profile;
   - reads outside the working directories (the bot's disk and the profile, via `--add-dir`) are blocked
     (`blockReadsOutsideWorkingDirectories`). That also keeps native Read/Glob on the profile working;
   - `~/.claude` and `~/.claude.json` are unreadable;
   - writes are allowed only to the bot's disk, not its `runs/` or `.claude/`, and not the profile. Its
     `denyWrite` overrides the write access `--add-dir` would give;
   - there is no unsandboxed fallback, and with `failIfUnavailable` Claude Code won't start without the sandbox.

   On Linux this needs `bubblewrap` and `socat` in the user's sandbox image.
4. **Egress allowlist** on the user's sandbox (a later step), so a login that leaked anyway couldn't be sent out.

Bash text matching (layer 1) is easy to dodge in a shell; for Bash the sandbox (layer 3) is the boundary. The
runner itself never opens anything under `~/.claude`: it only passes HOME to Claude Code and names those paths
in rules. Auto-memory is off (`autoMemoryEnabled: false`, `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`), as is
non-essential traffic.

**For provisioning:**
- Mount the profile disk read-only if Archil allows it.
- Keep the home disk out of every machine except the user's sandbox.
- Sibling bot disks are fenced by the hook (file tools) and the Bash read block. Until Red Team has checked that on
  the real binary with a login, don't colocate bots that shouldn't see each other.

## Tests

`npm test` uses a fake `claude` (`test/fake-claude.mjs`) that replays `test/fixtures/*.jsonl`. Like Claude Code,
it runs the PreToolUse hooks from `--settings` before each tool call, applying `onFailure`. It then really
performs the calls they allow. So a hook that let a credentials read through would put the fixture's fake token
into the run logs, and the tests grep for it.

Most fixtures follow the documented stream-json shapes. The "not logged in" and "sandbox unavailable" ones match
what the real claude 2.1.346 printed.

The binary tests (`test/binary.test.js`, on in CI with `ARCHIE_CC_BINARY=1`) run the real `claude`, never
with a real login. They need `claude`, `bubblewrap` and `socat`.
- **Trust boundary:** with an empty home, they plant hooks, a `disableAllHooks` and an MCP server on the bot's
  disk. A control shows the binary runs those hooks when project settings load; through the runner, none of them
  runs.
- **Tool policy:** a local mock Messages API (`test/mock-api.mjs`, via `apiEnv` with a dummy key) scripts the
  tool calls a prompt-injected bot would try. The real CLI, our hook, the rules and the sandbox then decide:
  - the profile is readable by Read and Bash `grep`, but Write and Bash writes are denied;
  - another bot's disk is denied to Read and Bash;
  - the login file is denied to Read, to a Read through a link, to Bash `cat`, and to a Bash command that dodges
    the text match;
  - a write inside the bot's disk works.

  Set `ARCHIE_CC_REPORT=1` to print what each call returned.

The live test runs the real `claude` on your own login:
- run 1 stores a fact in `memory/`;
- a fresh-session run 2 uses it;
- run 3 checks that attempts on the login file are denied.

It needs Linux with bubblewrap and socat, and a signed-in `claude` on `PATH`:

```
ARCHIE_CC_LIVE=1 node --test runtime-cc/test/memory.test.js
```
