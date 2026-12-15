# @archie/runtime

> **Frozen** (plan v3, decision 6): bots run through Claude Code on each user's own login
> ([runtime-cc](../runtime-cc/README.md)). This package stays for its disk scope and run-log format, which
> `runtime-cc` reuses, and as the place for non-Claude providers later. No new work before the MVP ships.

The bot runtime: one run = wake on an event, loop model turns and tool calls, log the run on the
bot's disk, return the reply. It runs inside a bot's sandbox with the bot's disk at `/mnt/archil/bot`
and the user's profile disk at `/mnt/archil/user`. In tests and local runs those are temp folders,
and the model still sees the `/mnt/archil/...` paths.

```js
import { runBot, createAnthropicProvider } from '@archie/runtime';

const result = await runBot({
  botDir: '/mnt/archil/bot',
  userDir: '/mnt/archil/user',
  provider: createAnthropicProvider(), // claude-opus-5-5, effort medium
  event: { kind: 'message', text: 'What should I cook tonight?' },
});
// { runId, status: 'succeeded' | 'failed', reason, reply, turns, usage, error }
```

## What a run does
1. Builds the system prompt: fixed instructions (cacheable), then `AGENTS.md`, `memory/index.md`
   and the user's `profile/index.md`. The event, run id and time go in the first user message,
   so the system prompt stays the same between runs and can be cached.
2. Loops `provider.step()` until the model finishes, refuses, gets cut off (`max_tokens` or the
   context window), or the budget runs out. The default budget is 25 turns, 400k tokens and 10 minutes.
   - The time limit covers the whole run, and it's cooperative. It's checked before every model
     call, tool call, prompt file and folder entry, and at the deadline the model request is aborted.
     One slow filesystem call isn't interrupted mid-way. A hard kill belongs to the worker that
     supervises the sandbox (step 3/4).
   - The token limit is a threshold, not a hard cap. Once it's reached, no new model call and no tool
     call starts. A turn already in flight can cross it, and a finished answer from that turn still
     counts.
3. Runs tool calls: `read_file`, `write_file`, `list_dir`, `search`. Bad input or a path outside the
   disks goes back to the model as a tool error, with no host paths in it. Tool calls from a cut-off
   turn are never run.
4. Writes `runs/<id>/event.json`, `transcript.jsonl` and `result.json` on the bot's disk. The folder
   must be new, the files are created exclusively, and all of it goes through the same confinement
   as tool calls.

## Files and safety
- Only `/mnt/archil/bot` (read/write) and `/mnt/archil/user` (read-only) are reachable.
- **The boundary is a mount.** By default each disk must be the top of its own mount of a whole
  filesystem, as an Archil disk is. That's checked in `/proc/self/mountinfo` against the opened root
  handle's mount ID, not its path. Then `rename(2)` and `link(2)` can't move a folder out of the disk
  or give outside data a name inside it. Every folder and file opened must be on the disk's own mount,
  compared by mount ID from `/proc/self/fdinfo`, not `st_dev`. So any mount nested inside a disk is
  refused, including a bind mount of the same filesystem.
- **Local folders need an opt-in:** `allowSharedFilesystem: true` (CLI: `--local-folders`), used by
  the tests and local runs. On a shared filesystem another writer could move an open folder out of the
  tree, so use it only on a machine you trust.
- **Paths are never checked and then used by name.** Each disk root is opened once as a handle. Every
  path is walked one component at a time from that pinned handle, through
  `/proc/self/fd/<dirfd>/<name>` (Node has no `openat()`), with `O_NOFOLLOW` at every step. So links
  are never followed, inside or outside the disk, and a folder swapped for a link mid-walk can't
  redirect anything. **This needs Linux**, which bot sandboxes run. On macOS the runtime refuses to
  start, so use a Linux VM or container to try it locally.
- Only regular files with a single link are read or written. FIFOs and devices are refused without
  blocking.
- Every read is bounded: 100 kB per `read_file` call and 20 kB per prompt file. Folders are read
  incrementally, never loaded whole. `list_dir` stops at 500 entries. Search stops at a cap on
  entries looked at, file count, total bytes, depth or matches, or at the deadline.
- `runs/` (the run logs) is written by the system only; tools can read it but not change it.
- The bot disk and the user disk must be separate, non-nested folders, never `/`, and different
  filesystems in the default mode.
- The user disk is read-only for now. Writes to the shared profile will go through an audited
  `remember_about_user` tool (plan step 8).
- Memory v1 is prompt-level: the model is told to write facts to `memory/facts/` and a line to
  `memory/index.md`, which is loaded at the start of every run. Step 8 adds the full memory model and
  "forget".
- The runtime doesn't enforce one run per bot. The control plane does (`runs_one_running_per_bot_idx`).

## Providers
`Provider.step({ system, messages, tools, signal })` does one model turn on provider-neutral
messages (see `packages/core/src/interfaces.js`). The runtime owns the loop, so a new provider only
translates shapes.
- `createAnthropicProvider()`: Messages API, `claude-opus-5-5` at effort `medium` (`ARCHIE_MODEL`,
  `ARCHIE_EFFORT`), top-level prompt caching, and server-side refusal fallback
  (`fallbacks: "default"`, beta `server-side-fallback-2026-07-01`). Usage sums every attempt in
  `usage.iterations`, so declined attempts count against the budget. The SDK finds the credentials
  itself, and in deployed sandboxes the key is injected at egress.
- `createScriptedProvider([...])`: plays back scripted turns, for tests.

## Try it
```sh
mkdir -p ~/tmp/bot && echo "You plan meals for me." > ~/tmp/bot/AGENTS.md
ant auth login   # or export ANTHROPIC_API_KEY
node runtime/bin/run.js --local-folders --bot-dir ~/tmp/bot "I'm vegetarian, remember that."
node runtime/bin/run.js --local-folders --bot-dir ~/tmp/bot "What should I cook tonight?"
ARCHIE_LIVE_TEST=1 npm test   # also runs the live memory test (a few cents)
```
