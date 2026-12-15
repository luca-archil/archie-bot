# @archie/runtime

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
2. Loops `provider.step()` until the model finishes, refuses, hits `max_tokens`, or the budget runs
   out (default 25 turns, 400k tokens, 10 minutes; on timeout the model request is aborted).
3. Runs tool calls: `read_file`, `write_file`, `list_dir`, `search`. Bad input or a path outside the
   disks goes back to the model as a tool error. Tool calls from a turn cut off at `max_tokens` are
   never run.
4. Writes `runs/<id>/event.json`, `transcript.jsonl` and `result.json` on the bot's disk.

## Files and safety
- Only `/mnt/archil/bot` (read/write) and `/mnt/archil/user` (read-only) are reachable. Paths are
  checked both as written and with symlinks resolved, so a link can't lead off the disk. Search
  doesn't follow links.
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
  (`fallbacks: "default"`, beta `server-side-fallback-2026-07-01`). The SDK finds the credentials
  itself, and in deployed sandboxes the key is injected at egress.
- `createScriptedProvider([...])`: plays back scripted turns, for tests.

## Try it
```sh
mkdir -p ~/tmp/bot && echo "You plan meals for me." > ~/tmp/bot/AGENTS.md
ant auth login   # or export ANTHROPIC_API_KEY
node runtime/bin/run.js --bot-dir ~/tmp/bot "I'm vegetarian, remember that."
node runtime/bin/run.js --bot-dir ~/tmp/bot "What should I cook tonight?"
ARCHIE_LIVE_TEST=1 npm test   # also runs the live memory test (a few cents)
```
