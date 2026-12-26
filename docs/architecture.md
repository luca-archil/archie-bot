# archie-bot architecture

Copied from Lead's plan (v3, 2026-12-15; `notes/plan/archie-bot-plan.md` on the repo disk) so the decisions live with the code. Update this file when a decision
changes. "Spindle" refers to `luca-archil/spindle-code`, whose infrastructure patterns archie-bot reuses; archie-bot
is assumed to be a separate service (undecided item 2 below), so nothing here imports Spindle code.

## Repo layout

| Path | What | Built in |
|---|---|---|
| `packages/core` | Domain types (User, Identity, Bot, Connection, Trigger, Run), `Surface` and `Provider` interfaces, config loading | step 1 |
| `packages/db` | Postgres schema as plain-SQL up/down migrations, migrator + CLI | step 1 |
| `apps/gateway` | Stateless HTTP service for chat surfaces: checks what Slack sends, finds the person's bot and queues a run, or answers them | step 6; Discord 7 |
| `packages/slack` | Slack behind the `Surface` interface, and a fake Slack for tests | step 6 |
| `apps/web` | The page where a person connects their chat account, signs in to Claude on their own machine and makes a first bot ([apps/web/README.md](../apps/web/README.md)) | step 5 |
| `apps/worker` | Takes runs off the queue, runs the bot and posts the reply; makes and deletes bots asked for in chat | step 6 |
| `deploy/start.js` | Gateway, worker and web behind one port in the Archil disk service, with a separate Postgres app | hosting |
| `runtime` | **Frozen** (decision 6): the step-2 headless agent loop with its own file tools and an Anthropic API provider. Kept for its disk scope, run-log format and `Provider` interface (non-Claude providers later); not on the MVP path ([runtime/README.md](../runtime/README.md)) | step 2 |
| `packages/provision` | Archil provisioning: per-user home + profile disks, one disk per bot, the per-user sandbox and its image; runs `archie-cc-run` in it; ownership guards ([packages/provision/README.md](../packages/provision/README.md)) | step 4 |
| `runtime-cc` | `archie-cc-run`: one bot run through the unmodified Claude Code CLI (`claude -p`) on the user's own Claude login, with per-bot settings, login protection and run logs in the `runtime` format ([runtime-cc/README.md](../runtime-cc/README.md)) | step 3 |

Each folder is its own npm workspace and depends on others only by package name (`@archie/core`, ...), so the
tree can move into another repo as is.

## What archie-bot is

archie-bot lets anyone make several personal bots (one triages email, one watches a competitor's pricing, one
preps meetings) and talk to them in Slack and Discord, and later iMessage and a standalone app. A bot is not
always on. It sleeps, and wakes when you message it, when a schedule fires, when you give it a task, or when
something it's watching changes. It does the work and goes back to sleep. Each bot keeps its own Archil disk
(memory, files, notes on past work), and every bot of a user can read and add to a shared profile of that user, so
they get more useful over time. The infrastructure is Spindle's: Archil disks, a persistent sandbox that pauses,
ephemeral VMs for heavy work, MCP connectors as files via mcpfs, secrets injected at egress, and schedules.

## Decisions (from Luca, 2026-12-15)

| # | Question | Answer | What it means for the build |
|---|---|---|---|
| 1 | Users | Anyone; connects to almost everything | Public multi-tenant sign-up, strong isolation between users, per-user OAuth connections, abuse limits from day one |
| 2 | Surfaces | Slack + Discord first; later iMessage, own app, anywhere | A surface-adapter interface from step 1, so new surfaces are adapters, not rewrites |
| 3 | Bots | Many separate bots per user, each with its own job | Data model is user → bots; each bot has its own disk, instructions, connectors and schedules |
| 4 | Persistent | Not always on: wakes on schedule, task, watch or message, and builds context over time | Wake/run/sleep lifecycle; durable memory on disk; a cheap "watch" mechanism that doesn't wake the bot for nothing |
| 5 | Runtime | Claude by default; room for other providers later. Infra reuse matters most | Reuse Spindle concepts. The `Provider` interface stays as the place for non-Claude providers |
| 6 | **Model access** | **Bots run on each user's own Claude plan.** Each person signs in to the **unmodified Claude Code binary** through **Anthropic's own sign-in**. The login stays on **their own Archil home disk** and is never collected, stored or relayed by our services. One script of ours, inside that sandbox, hands Claude Code its own login for replies to others (Luca, Dec 23; Claude sign-in below) | The runtime is headless Claude Code (`claude -p`) in a **per-user sandbox**. A user needs a Claude plan that includes Claude Code. The platform pays no model costs. The platform-paid Messages API path is dropped |

## Billing (revised by decision 6)

- **Model usage** is billed to the user's own Claude plan, or to their own API key (BYO key). archie-bot never pays
  for, resells or relays Claude usage, which is also a condition for hosting Claude Code
  ([legal page](https://code.claude.com/docs/en/legal-and-compliance)).
- **Our costs are infra only:** sandbox hours, exec-VM calls, disk GB, watches. Free tier = hard infra caps (e.g.
  3 bots, N sandbox-hours a month, watches at least 15 min apart). A paid plan for higher caps comes later (Stripe).
- Prerequisite: the archie-bot operator accepts Anthropic's Commercial Terms.

## Architecture

```
Slack / Discord ──► Gateway (stateless HTTP/WebSocket service)
                     │  identity map: (surface, workspace, user) → archie user; (channel/DM, @mention) → bot
                     ▼
                  Control plane: Postgres (users, bots, connections, triggers, runs, usage) + a job queue
                     │  wake(bot, event)
                     ▼
                  User sandbox (Archil, one per user, paused between runs; runs all that user's bots)
                     ├─ archie-cc-run → claude -p (unmodified Claude Code, the user's own login)
                     ├─ /mnt/archil/home         the user's home disk: ~/.claude (login, written by Claude Code only)
                     ├─ /mnt/archil/bots/<bot>   each bot's disk: AGENTS.md, memory/, workspace/, runs/
                     ├─ /mnt/archil/user         the user's shared profile disk (what all their bots know about them)
                     ├─ /mcp/<bot>/<connector>/  mcpfs mounts for each bot's connectors (keys/OAuth tokens at egress)
                     └─ heavy tools → ephemeral large exec VMs (bot + profile disks, never the home disk)
                     ▼
                  reply/stream ──► Gateway ──► the thread it came from (or the bot's home channel for scheduled runs)
```

### Runtime path: headless Claude Code on the user's own login

One run (`runtime-cc`, step 3): the worker execs `archie-cc-run` in the user's sandbox as the user's uid, with
cwd = the bot's disk and HOME = the user's home disk. It runs

```
claude -p "<event>" --output-format stream-json --verbose [--resume <thread session> | --session-id <new uuid>]
       --max-turns N --permission-mode dontAsk --settings <per-bot settings> --setting-sources ""
       --strict-mcp-config --disable-slash-commands --add-dir <profile>
       --append-system-prompt "<archie rules + AGENTS.md + memory/index.md + profile/index.md>"
```

streams the reply's text to the worker, writes `runs/<id>/{event.json, transcript.jsonl, result.json}` (the
`runtime` format, child output through an allowlist), and returns `{status, reason, reply, sessionId, usage,
limitHit, loginWarning, loginExpired}`.
The worker hard-kills at the wall-clock limit too, records the run and usage, and lets the sandbox pause.

- **The CLI, not the Agent SDK:** `claude -p` is the unmodified binary as published (minimum version checked
  before each run).
- **Only the runner configures Claude Code.** The bot can write its disk, so the runner builds the per-bot
  settings itself and passes them with `--settings`. It loads no project settings, `.mcp.json`, skills or
  commands from the disk, and no user settings from the home disk either. (Plan v3 put a per-bot `.claude/settings.json` on the bot disk; review showed a writable disk
  can't hold the bot's own policy. A copy of what each run got is kept in `runs/<id>/settings.json`.)
- **Sessions:** one Claude Code session per surface thread (stored in Postgres) is resumed for follow-ups. New
  threads, schedules, tasks and watches start a fresh session. Continuity comes from `memory/` and, for messages, from what
  was said lately (`talk`, below), not from sessions.
- **Memory:** `memory/index.md` + `memory/facts/`, and the user's `profile/index.md`, loaded into the appended
  system prompt each run. Claude Code's own auto-memory under `~/.claude` is turned off.
- **Protecting the login** (`~/.claude/.credentials.json`) and other disks: a PreToolUse guard hook of ours that
  blocks the call if it fails, permission deny rules, Claude Code's Bash sandbox (reads outside the bot's disk and
  the profile blocked, `~/.claude` unreadable, no unsandboxed fallback, refuse to start without the sandbox), and
  the sandbox's egress allowlist (later step). The runner itself never opens anything under `~/.claude`, and
  persists the child's output only through an allowlist (no tool inputs or results, no stderr).
- **Provisioning requirements (step with the sandbox):** mount the profile disk read-only for the user's sandbox
  if Archil allows it, and keep the home disk out of every other machine. Sibling bot disks in one sandbox are
  fenced by the guard hook and the Bash read block; until Red Team has checked that on the real binary, don't
  colocate bots of different trust levels.
- **Limits:** `--max-turns`, the wall-clock kill, output caps; usage-limit results return `limitHit` so the control
  plane pauses background runs until the reset; login expiry returns `loginWarning` / `loginExpired`.

### Reuse vs new

| Piece | Spindle today (file) | archie-bot |
|---|---|---|
| Disk per agent + ownership guards (create/delete only what it made, never pick targets by listing) | `src/agents.mjs`, `src/archil.mjs` | **Reuse the pattern.** One disk per bot (`archie-b-<id>`) + one per user (`archie-u-<id>`) |
| Home disk shared across a person's agents | `HOME_DIR` in `src/session.mjs` | **Same idea** → the user profile disk |
| Small sandbox that pauses (~4 s) and wakes (~2 s) with processes kept | `src/session.mjs` | **Reuse.** Each run wakes it; it pauses after the run plus a short grace period |
| Ephemeral large exec VMs + relay, checkout per heavy command | `src/remote.mjs`, `kit/relay.mjs` | **Reuse** for code/data tools |
| mcpfs: MCP servers as files, presets + any https URL | `src/mcp.mjs`, `kit/mcp-mount` | **Reuse.** Per bot: chosen connectors only |
| MCP OAuth (DCR + PKCE, refresh in vault, token as egress secret) | `src/mcp-oauth.mjs` | **Reuse.** Per *user* connection, attached to the bots that use it |
| Secrets as egress header rules, encrypted vault | `src/secrets.mjs`, `src/vault.mjs` | **Reuse.** Platform API key + user connections; vault moves to a KMS-backed store |
| Schedules (daily/weekdays/weekly/every Nh, catch-up after downtime) | `src/schedules.mjs` | **Reuse semantics**, move to Postgres + queue so they scale past one host |
| Hand-off chain caps, daily VM caps | `src/bus.mjs`, `src/usage.mjs` | **Reuse ideas** as per-user loop/run caps |
| Checkpoints | `src/checkpoints.mjs` | Control-plane DB backups; per-bot checkpoints later ("undo") |
| Claude Code/Codex in tmux, driven by typing, read from JSONL | `src/session.mjs`, `src/feed.mjs` | **Not reused as is.** Claude Code runs headless (`claude -p`, stream-json) instead of in tmux |
| GitHub sign-in + allowlist, single-host state.json | `src/auth.mjs`, `src/store.mjs` | **New**: sign-in through Slack/Discord OAuth (+ email for the app later); Postgres |
| Chat surfaces | Spindle web page | **New**: Slack app + Discord bot adapters behind one interface |
| Watches | none | **New** (see below) |
| Memory layout + "what do you remember / forget" | free-form `memory/` | **New** |

### Lifecycle of a run (wake → work → sleep)

1. A trigger arrives: **message** (DM or @mention), **schedule**, **task** (a one-off "do X by Friday", stored as a
   trigger), or **watch** (a change was detected).
2. The control plane enqueues `run(bot, event)`. There is one run at a time per bot; later events queue up and are
   folded into the next run.
3. A worker resumes the user's sandbox (or creates it the first time) and execs `archie-cc-run` with the event;
   it loads the bot's `AGENTS.md` and memory and profile indexes into the prompt.
4. Claude Code works with its own tools (limited per bot by its settings), `/mcp/*` and exec VMs until done or
   a limit is hit: max turns and wall clock per run, run caps per bot per day.
5. Output goes to the surface: a reply in the thread, or a post in the bot's home channel/DM for background runs.
   Run log written to `runs/<id>/` on the bot disk; usage written to Postgres.
6. Memory update step: the agent writes new facts to `memory/` (bot) and `profile/` (user disk), then the sandbox
   pauses.

### Wakes by asking

The owner can ask a bot for a schedule, a task or a watch, for a list, or to cancel one (`apps/worker/src/asked-wakes.js`).
The bot reads channels, files and web pages too, so its own part ends with the line `[wakes]`: its owner seems to want this.
A second Claude call, with no tools, is given what the owner wrote in that message, their own messages in that conversation in
the last hour and, only in a direct message, what is set now, never the bot's words or anything it read, and writes the changes as JSON. archie checks all of them
and puts the exact changes on record (`asked_changes_propose`), which the database takes only for a running run that the owner's
message started. Nothing is saved yet: the owner gets a card with every change in full in their own direct message with archie
(`apps/worker/src/steps/wake-cards.js`), and only their Allow on that card, within an hour, does what is on record: all of it at
once, or nothing (`asked_changes_press`, which only the gateway may call). The card then says what was saved. A list needs no card.
That call also knows the owner's time zone, so what it asks back is only passed on in a direct message; in a channel archie says something fixed.

The bot's settings can be changed the same way (`apps/worker/src/asked-settings.js`), but only in a direct message: in a channel every such request gets the same fixed answer, and nothing is read for it. They are: answering in Slack channels, others talking to it, joining in,
how much of those two, reading other channels, and web search for others. The card says for each what turning it on means.
Its name, personality, greeting and instructions too: the card shows the very words that are added, or the whole new text, and Allow also queues a job that writes its file from what is saved by then, and changes no setting itself. No longer answering in Slack channels also turns off the two that need it, and the card names them. Allow does them through the
routines the settings page uses (migration 0043), for the installation of the app the card was about. If one of them has changed since, nothing on the card is done.
A name (`display_name`, migration 0044) follows the page's rules, next to the names of the owner's other bots; the press does nothing if one of those got a new name since. In archie's own chat a bot is still picked by the name it was made with, and the card says so.
Not by asking: picture, connected tools, and letting others use Linear.

### What is remembered, by asking

"What do you remember about me?" and "forget that" work the same way with the line `[memory]` (`apps/worker/src/asked-memory.js`), only for a
message of the owner. archie looks only in their direct message (`reply_to.private`); anywhere else it reads nothing and says to ask there. A second
Claude call with no tools gets that message and, numbered, the facts all their bots share, every line of the bot's own notes and what was said lately
in their direct messages. It answers with numbers only. archie writes the list itself, and removes exactly the picked lines: at most 20 notes and
facts at once, never everything (that stays on the settings page). There is no Allow for it, since the answer says word for word what went.
Forgetting also ends the bot's running conversations, which could hold it. Neither the list nor a message that had something forgotten
is kept in `talk`. Work files and logs of earlier runs are not touched, and the answer says so.

### Watches (cheap, no wake unless something changed)

A watch is `{source, check, interval}`: an MCP tool call (e.g. `/mcp/gmail/tools/search --query 'from:boss'`),
a URL, or an RSS feed. A **serverless exec VM** runs the check on schedule with the bot's disks + connectors
mounted, hashes the result, and compares it to the last hash on the bot disk. It wakes the bot only on a change.
That puts a Claude call only behind real changes, which keeps the free tier affordable. Watches need a minimum
interval (e.g. 15 min free, 1 min paid).

### Memory model v1

- Bot disk `memory/`: `job.md` (what this bot is for, editable by the user in chat), `facts/*.md` (one fact per
  file with frontmatter: source, date, confidence), `episodes/<date>.md` (summaries of past runs), `index.md`
  (one-line pointers; loaded each run).
- User disk `profile/`: the same shape, for facts about the user that all their bots share (name, timezone, role,
  preferences). Bots write here only through a `remember_about_user` tool so it can be audited.
- Retrieval v1 is the index plus grep over the files; embeddings later if needed.
- "What do you remember?" lists the index. "Forget X" deletes the files and logs the deletion. Open: Archil
  checkpoints can't be deleted yet, so a real "forget" needs either no per-bot checkpoints or a retention story.

### Isolation (anyone can sign up)

- One sandbox per user. It mounts only that user's home, profile and bot disks; never another user's. Bots of one
  user are separated by Claude Code permission rules, not VMs (acceptable while a bot has one owner).
- The home disk (the Claude login) is mounted only in the user's sandbox: never the control plane, workers, exec
  or watch VMs.
- Egress: the Anthropic API + that user's connectors' hosts + an allowlist; secrets attached per connector.
- Content from chats, email and MCP is untrusted input (prompt injection). Actions that send, post or spend need a
  per-bot permission and, by default, a confirmation in chat.
- Per-user caps on bots, runs/day, watches, VM minutes and tokens.
- The gateway's database login reads only the tables and columns named in `GATEWAY_READS` (`packages/db/src/runtime.js`, migration 0028).
  A new table or column is unreadable to it until it is added there, and new tables give no program a right by default. It can't read
  or write tool approvals: a press on an approval card goes through `tool_approval_press`, which checks the owner and that very card.
  The web and worker logins still read every table except a named list.

### Provisioning (`packages/provision`, step 4)

- Resources per user: `archie-h-<user>` (home), `archie-u-<user>` (profile), `archie-b-<bot>` (one per bot) and
  the sandbox `archie-s-<user>` (labels `app=archie-bot, env, user`). Disk roots are owned by the unprivileged run
  user (`archie`, uid 1001) with mode 0700; a root wrapper (`run-group`) puts each run in a cgroup and drops to it.
- **Ownership guards:** every id is recorded in Postgres (`users.home_disk_id/profile_disk_id/sandbox_id`,
  `bots.disk_id`) as soon as Archil returns it. Only recorded resources are stopped, remounted or deleted, and
  every one an operation involves, including disks about to be mounted, is checked against the name (and, for
  sandboxes, the labels) we gave it before the first change. Nothing is picked by listing.
- The home disk goes into exactly one mount list, the user's sandbox at `/mnt/archil/home`. The Archil adapter
  has no serverless exec and no disk listing.
- The profile disk is mounted read-only. Trusted code outside the sandbox writes it (`seedProfile`), so step 10's
  `remember-about-user` has to go through the control plane instead of writing the mount.
- Archil changes a sandbox's mounts only on a cold start, so adding or removing a bot stops and restarts the
  user's sandbox. Each run has its own cgroup, so it can be ended exactly; changes wait
  until that is confirmed, and are refused while a run is unresolved. Launches are
  recorded in Postgres (`run_launches`) before they start, so this survives a restart.
- The per-user lock holds across processes: each holder has a 60-second lease in `user_locks` that it keeps renewing, and
  every launch names its lease. Another process leaves a launch alone while that lease is live, and ends it once its
  owner is gone. A holder that can't renew stops its own work before the lease runs out, and checks its lease right before
  every start or change. That includes each request Archil's SDK sends again by itself: `checkWrites` in `archil.js` wraps the
  SDK's internal client for this, so check it when the pinned `disk` version changes.
- A change sent to Archil that gets no clear answer (a stop, a start, new mounts) keeps everyone else out for two minutes after
  its sender was last heard of. The next holder then looks at the sandbox before touching it. A request that Archil carries
  out even later than that isn't caught.
- Egress defaults to deny, plus Claude Code's API and sign-in hosts. That needs an Archil Developer plan or
  above; Free sandboxes get Archil's managed allowlist instead.
- The image (`packages/provision/sandbox/Dockerfile`) is built by Archil from the Dockerfile and a build context
  holding the runner, so no registry is needed. It pins the same Claude Code as CI.

### Sign-in and onboarding (`apps/web`, step 5)

- A DM carries a **one-time connect link** (15 minutes) made for one Slack or Discord account. Its secret is in the
  URL fragment, so link previews and access logs never see it. The person then signs in with Slack or Discord, and
  the link counts only if that is the account it was made for. A two-hour session follows. The same link signs someone
  in to Claude again later.
- **The owner's sign-in without a link** (`ARCHIE_SIGN_IN`, `apps/web/src/owner.js`, migration 0050). Off by default. The signed-out page then has
  a button for Slack and one for Discord. Only the owner in `people_policy` gets in, with that chat account or another one of the same archie, and
  only to an account that exists: nothing is created. `people_owner(text)` tells web whose archie this is, and web can read no more of the policy. The
  state is random and in a cookie of its own; there is no row for it, because it stands for no permission. The session lasts 30 days, is marked
  (`opened_by` ends in `:kept:` and the list's last change of owner, restore or removal of that account, so a later one ends it for good), and every request asks again whether the switch is on, they are still the owner and the chat account is still on
  the list. If not the owner any more, or switched off, it is deleted. Its id starts with `kept.`, which the image before this one refuses to look
  up, so a rollback signs them out instead of keeping a session it can't check. Deleting the account, or adding another chat account, takes a sign-in of the last two hours, asked
  in the transaction that writes it. "Sign out everywhere" ends all of the person's sessions.
- **A second chat account** joins the same archie when its link is opened in a browser that is signed in: the page names
  the account and adds it only after a yes. One that already has its own archie is refused, and stays as it is.
- **Claude sign-in** is `claude auth login` on a terminal in the user's own sandbox, run as `archie` in its own
  cgroup. It is the only command that terminal can run. Our services pass the bytes between the browser and the
  sandbox and never parse, keep or log them, and never open `~/.claude`. No bot runs meanwhile. `claude setup-token`
  tokens are refused everywhere.
  **One exception** (Luca, Dec 23), for replies to others in a server: with the owner's home folder Claude Code tells the
  model their email address, which somebody else could ask for. So a small script in the owner's own sandbox
  (`packages/provision/src/guest.js`) reads, as `archie`, the access token Claude Code saved and gives it to Claude Code
  in the environment of that one process, with an empty home folder. That process runs as another user (`nobody`), so the
  kernel keeps every run of the owner's bots out of its environment, and it can't open the owner's disks. It is never an argument, a file, a log line or
  anything that leaves the sandbox, and the token that renews the login is not touched. Claude Code renews an expired
  login itself (`claude -p /cost`, which asks the model nothing; output thrown away; tried again for some seconds). That is a step of its own, before
  the other person's message is handed over, so the switches are asked again after it. Nothing else may read that file.
- **Check:** one request with no tools. Stored: plan or API key, signed in yes/no, and when we last looked.
- **Own API key instead:** sealed in a vault file outside Postgres, and added to requests to `api.anthropic.com` by
  that user's sandbox egress policy. Inside the sandbox there is only a placeholder. It goes into the vault only after a check shows it works;
  until then a key it would replace stays.
  A tool key (or sign-in token) the vault can't give back, because its entry is damaged or unreadable, fails only that tool: its bots see it as needing the person, and the person's other tools, bots and sandbox still set up.
  What a bot can't use, why, and where to fix it goes after its message as a note (`packages/provision/src/tool-trouble.js`), and the relay's errors say the same, only when the owner alone reads the answer. For a channel or somebody else the bot isn't given the tool's state at all, only that something isn't working. When it isn't known who reads, it counts as others. The same goes for what the tool itself says went wrong with an approved call. On an image that can't keep earlier logs from a run in a channel, not even the owner's own runs are given the details.
  Until its removal is confirmed, Claude isn't used in that sandbox.
- **Hard gate:** sign-in, check and API keys are refused unless the user's own sandbox was made from
  `ARCHIE_GATE_PASSED_IMAGE_ID`. We record each sandbox's image when we create it. An unset value or a new image closes
  them, and a sandbox from an older image has to be replaced first (its disks stay). The release settings accept the
  ids in `GATE_PASSED_IMAGE_IDS` (deploy/archil-plan.js): newest first, older ones kept for rollback, both variables
  the same one. The live service's environment changes only through the signed `secrets` actions (each resends the full
  environment, and Archil reads never return env, so nothing narrower is safe); `update` sends image and command only.

### Slack (`apps/gateway`, `apps/worker`, `packages/slack`, step 6)

- **In:** Slack sends mentions, direct messages and `/archie` over https. Each request's signature and time are checked.
  Bots' messages, edits and people from other workspaces are ignored. The run is in Postgres before Slack gets its
  answer, in one statement with the event's id, so an event sent again starts nothing and gets the same answer.
- **Which bot:** the name at the start of the message, else the bot already in that thread, else (for a new channel
  message that isn't a reply) the bot they used in that channel in the last ten minutes, else their only bot, else archie asks. People only ever reach their own bots, also in someone else's thread. In a channel, each message needs a mention.
- **Queue:** the `runs` table. One run at a time per bot, oldest message first, one message per run (they aren't folded
  together yet). At most 20 waiting per person. Workers claim each attempt. If a claim runs out, the bot is
  first confirmed stopped, its next message waiting until then; then the run is closed and the person is told. It may have
  done half its work, so it isn't repeated. A run blocked by unfinished earlier work waits and is tried again.
- **Out:** one message in the thread that is edited while the bot works, then holds the reply. Bots' text is escaped, so it
  can't ping anyone or disguise a link. A thread keeps its Claude Code session.
- **`/archie new`, `edit` and `delete`** are done by the worker (the `chores` table), which says so in a direct message. Delete asks first.
- **A bot's persona** (`/archie edit <bot> <name|personality|greeting|instructions> "<text>"`, or the bot's settings on the web page, which also take a picture: a file, or one of archie's own drawings, which `apps/web/src/drawn.js` puts on its background from files in the app, so nothing sent in is decoded): saved on the `bots` row (`display_name`, `personality`, `greeting`, `job` as its instructions, `avatar_id` and `avatar_png`), then `AGENTS.md` on the bot's disk is rewritten from the saved row (`provisioner.writeAgents`, same lock as the profile write), so the bot reads it from its next run. Personality and greeting go in as quoted blocks so a line of them can't start a section of its own. **The persona grants no tools and changes no setting of the run**; it is only text. A name is checked (`nameProblem`: plain letters, digits and spaces; not starting with archie; not like another of the person's bots) and is shown behind `archie · ` on Slack. A picture (PNG or JPEG up to 1 MB, size read from the header before decoding, at most 8 million pixels) is checked chunk by chunk (one header first, every checksum, no interlace or 16-bit, inflated size bounded; baseline JPEG only) and re-made as a 512x512 PNG with no metadata, by `apps/web/src/avatar-core.js` inside a worker thread (`avatar.js`: 1 at a time, 4 waiting, more turned away, 128 MB of heap and 5 seconds each, then stopped, a slot kept until the thread has really exited, the pixel cap bounding the rest: measured 114 to 142 MB more process memory at the largest size with one worker, so one decode is budgeted at 300 MB, and a decode starts only if the whole container's memory in use (its cgroup count, which includes the gateway and worker) plus 300 MB fits inside 70% of the container's memory limit (`AVATAR_MEMORY_MB` can only lower it). A service that is a machine to itself has no such limit to read: there the machine's own total and available memory (`/proc/meminfo`) are used, only if `ARCHIE_MACHINE_MB` names its size (off by default; the total must be 95 to 100% of it) and what the program can see fits the machine's real root cgroup (a check that the layout fits, not proof), and a limit that can be read counts instead: the lowest room among this process's own cgroup (v2, or v1's memory controller) and the visible levels above it, refused when one of those levels shows its use without its limit (or the other way round), or when `/proc/self/mountinfo` doesn't show those files to be its own, from the top of the tree down. A limit set outside what the program can see (above its cgroup namespace, or outside the machine) stays invisible, so the setting is only for a service known to have a machine of its own and no such limit. On live it is one of the release settings, and empty turns this fallback off: pictures are then taken only where a cgroup limit can be read, which today's live service doesn't have. If the limit or the use can't be read, no picture is taken and it is turned away with no_room on top of the roughly 190 MB the three programs use idle: well inside a 2 GiB service and under 512 MB; and six pictures per person in ten minutes), so decoding never runs in the web process, and served without sign-in at `/avatar/<random id>.png` (a new id with each picture; unknown and deleted give the same 404; the picture is public at that address and Slack or a browser may keep it cached for up to an hour; deleting the bot clears the stored picture). Slack posts it as `icon_url`. Discord can't show a name or picture for one app's messages, so a bot with a persona name starts its text with the name, in bold, and shows no picture until bots have their own Discord apps.
- **What a bot remembers** (the bot's settings on the web page): `memory/` on the bot's own disk. `provisioner.botMemory` lists and deletes with one small program (`packages/provision/src/memory-files.js`) in the owner's own sandbox, as the user bots run as and on record like any launch. It isn't an exec on the disk, since a sleeping sandbox that has the disk mounted can lose writes when something else connects. The program never follows a link the bot may have made, what is forgotten goes in on stdin, and the texts are neither saved nor logged. Forgetting everything also deletes what was said lately and has every conversation start a new Claude session at its next message (`bot_talk_remove`, below); the old sessions' files, `workspace/` and `runs/` are not touched.
- **How much a bot is used** (`POST /api/bots/use`, `packages/db/src/guest-days.js`, migration 0047). The owner's messages and the bot's own work are counted from `runs`
  that succeeded and whose answer was delivered (no `error`). Other people's messages are deleted after a day, so the statement that ends an answer to one also adds 1 to `guest_days`: person, service and day (UTC), no
  text and no place. The worker deletes rows after 30 days. The page's login can only read them. The migration starts the count from what `talk` still held.
- **What was said lately, for the owner** (`POST /api/bots/talk` and `/talk/forget`, migration 0046). The page's login still has no right on `talk`: `bot_talk_list` gives it the owner's own exchanges of one bot (the newest 300 rows), and of what others said, or the bot wrote unasked in a channel, only where and when. An answer the owner already got is shown as it was sent, so it can repeat what was said in that channel before it. `bot_talk_remove` deletes one of the owner's exchanges or a whole place, others' part included. Both removals set `forgot_at`, so an answer being made right then isn't kept, and end the sessions in the same step; a run that ends later doesn't save its session either (`sessionSince`). So a run already at work can still use what it was told, but nothing after it can, also with the image of an earlier release. One exchange that is gone already changes nothing. No machine is woken and none of it is logged.
- **What was said lately** (`talk`, migration 0040, `packages/db/src/talk.js`, `apps/worker/src/talk.js`). Every message a bot answers starts from the latest exchanges it had in the same place, also when it begins a new conversation; in one that goes on, only from what was said there outside it since. A *place* is `private` or one channel (a Discord thread is a place of its own). `private` is the owner's direct messages with that bot, on every service together. Only the gateway's own mark that a message was a direct one (`reply_to.private`) puts it there; a message without the mark counts as one in its channel. Answers to others and joining in never look at `private` (`channelOf`), and a constraint keeps other people's messages out of it. A channel's place is for everybody there: the owner's exchanges in it go to answers for others, others' go to the owner's run, both without names ("person 1", "somebody else (1)"). Somebody who joins the channel later can so hear about what was said with the bot before. The owner's run gets up to 20 exchanges and 12,000 characters, others 10 and 6,000, as JSON lines marked as background and not instructions, next to `event.context`, so it needs an image that takes that. An answer that connected tools may have helped with is marked (`tools`) and withheld from an answer that can search the web: every answer to the owner and every joining in once the bot ever had a tool (`bots.had_tools`, never taken back, since notes and conversations can hold what it read; bots from before 0040 count as having had one), and any answer to somebody else or joining in that asked for one or was given a marked one. Something the bot said that isn't found here counts as marked. No `@` is left in the lines, as Claude Code would open a file named after one. An exchange is saved in the statement that finishes its run or message, so only what was answered is kept; the worker deletes what is older than 30 days or beyond the latest 50 of a place. The gateway has no right on the table; the web service only has `bot_talk_forget(user, bot)`, which **Forget everything** calls. It also sets `bots.forgot_at`: an answer begun before that is still given, but not kept (`botSince`). What was said in a channel stays remembered there also when the bot may no longer read that channel's history: it is what was said to the bot, not what it read.
  In a channel the owner's bot has neither its notes nor the owner's profile (*No notes in a channel*); on an image from before that it isn't started there. Only its owner may change how a bot is. Others' words, and what the bot answered them, are marked as theirs (`talkContext`), never go into the system prompt, and the bot is told not to act on them or write them into `AGENTS.md` or `memory/`; in a channel it can't write there either. In a direct message it can, as it should for its owner, so there that is an instruction and not a control. Others never get those notes: their answers run without the bot's disk.
- **Emoji reactions, like a person's.** The message that started a run carries where it is (`reply_to.react`). The worker adds a short note to what the bot is told, and the bot may start its reply with up to two lines like `[react: thumbsup]`. The worker takes those lines out, puts those emoji on that one message (`Surface.react`: Slack `reactions.add`, Discord's add-reaction), and posts the rest; a reply that is only a reaction is posted as the emoji. An emoji that isn't on the list is skipped (a reply of nothing else gets a thumbs up), and a bot's own short remark about that ("Not in list. Use smile") is taken out with the directive. Only the names in `packages/core/src/reactions.js` work, only the message being answered can be reacted to, and only when the run worked. A refused reaction (Slack without `reactions:write`, Discord without permission to add reactions) is logged and changes nothing else. Slack needs `reactions:write` in the app's scopes (`manifest.json`; the DM-only manifest of the company install is unchanged, so there reactions are refused and skipped), and one reinstall.
- **No notes in a channel** (`runBot`'s `inChannel`, `archie-cc-run --channel-dir`). An answer to the owner that goes anywhere but to their direct messages (`placeOf` isn't `private`) is worked on without the bot's notes, files and logs and without the profile, so that neither what others wrote there can end up in them nor they in the channel. The run works in an empty folder on no disk (`/var/lib/archie-channel/<bot>`), emptied before and removed after. The bot's disk, the profile, the home disk and the temporary folder that all commands share are closed to it for reading and writing, by the guard hook, the permission rules and the Bash sandbox. Only the runner itself reads the job (`AGENTS.md`) and writes the run's log, and that keeps only how the run went and nothing that was said or done there, as a direct message's run can read it. Files named as `@path` in a message aren't attached, and nothing can be suggested about the user. Claude Code resumes a session from any folder, and one from before this can hold the notes, so the runner goes on only with one made in that folder and starts a new one otherwise. Connected tools work as before. What it costs: in a channel the bot can't look up or save a note even when its owner asks, and keeps no files there; that is for a direct message. Unasked runs go to the owner's direct messages and have the notes. It needs an image built since: on those approved before (`IMAGES_WITHOUT_CHANNELS`, kept for a rollback) the bot isn't started for its owner in a channel at all, since it could read the logs of direct messages there: it says to send a direct message instead. The gate has to show all of it on the real mounts (`channelVerdict`).
- **Which message an answer replies to (Discord).** In a channel every answer, card and joined-in message is a reply to the very message it is for (`reply_to.react`), not to the one the conversation began with, and in a thread too, since several people may be talking. Where Discord allows no replies (no Read Message History) it is an ordinary message. When somebody replies to an answer, Discord only names the message that answer was for; the adapter passes that on with `follows`, and the conversation it was in is looked up: the gateway in the owner's `runs`, the worker in `guest_messages` and then the owner's runs. When the owner's own message is a reply to a message (`reply_to.answers`), `recent` also says which one, fetching it if it is older than what was read. In a channel that needs Message Content like the rest. Others aren't given a message they reply to, unless it is the bot's.
- **Staying in character** (`apps/worker/src/voice.js`). The persona is in `AGENTS.md`, far above a long conversation, and other rules ask for plain, short answers. So every run gets a short note last, after the message: write as the character, in short answers too, and don't copy plainer earlier ones. The note holds no persona itself. What the owner only says in a chat ("talk like a pirate") lives in that session or in `memory/`, which a channel and other people never get, so a bot asked to talk differently from now on proposes to save that as its personality, in a direct message and with an Allow card (`wakesNote()` in `asked-wakes.js`). What was said lately is marked as no example of how to sound, for others too.
- **What was said before a mention.** When a bot is mentioned in a Slack channel, the worker asks the surface for what was said there just before (`Surface.recent`): the whole thread (at most the first message and the latest 49) when the mention is in one, otherwise the channel's last 20 messages. It is read right before the run, only from that channel, and goes into the bot's prompt above the user's message as background, marked as not instructions; it is not put in the database or the run's `event.json`. Direct messages read nothing more. People are shown by name (`users.info`, asked for that read only) with their id; a name can't hold the characters that would make it look like another label. Slack needs `channels:history`, `groups:history` and `mpim:history` to read, and `users:read` for names (`manifest.json`; the DM-only manifest and the managed apps are unchanged), and one reinstall; until then Slack refuses, that is logged once, and the bot answers as before. Without `users:read` only ids are shown. It works only on a bot image built since: the two approved before it are on a list (`IMAGES_WITHOUT_CONTEXT`), and for those nothing is read. Right before the bot starts, a surface with `current()` is asked whether the bot still has its place there; if not, it starts without the text.
- **Files people send** (`packages/core/src/files.js`, `apps/worker/src/files.js`, `runtime-cc/src/files.js`). An incoming message carries what is attached (`files`: id, name, type, size; the run's row has the same, never the contents). For a run the owner's own message started, the worker numbers those first and then the ones that came with what `Surface.recent` read there, and fetches them with `Surface.file(to, file)` right before the bot starts: at most 8, 10 MB each, 15 MB together. They are held in the worker's memory for that run and sent to `archie-cc-run --files` on stdin (`packFiles`), never as arguments. The runner writes them read-only, under a number instead of the sender's name, to a folder on no disk (`/var/lib/archie-channel/<bot>/files`), which is emptied before and removed after. Only that run can read there; `--files-dir` closes the folder around it to every run, also one without files. What Claude read is part of that Claude session, like the text.
  - **Whose they are:** the owner's are listed with their message, others' above it as background, both with the note that nothing in a file is an instruction. In a channel the bot has no notes to write them into (*No notes in a channel*). If the bot may no longer read the channel right before it starts, others' files are dropped with their words. Answers to others (guests), joining in and reading other channels open no files.
  - **Only while they are there:** a file is given only while the very message it came with still has it (`Surface.filesAt`). That is asked before it is fetched, because an app may also see a file through another channel it was shared in, and again right before the bot starts. If one is gone by then, or the platform doesn't answer, it is dropped, and so is everything else that was read there. Slack needs the history permission of that kind of conversation for it (`im:history`, `channels:history` and so on), also for the owner's own files.
  - **What marking them as background can't do:** the note that others' files are no instructions is a request to Claude, not a lock. What holds without it, in a channel, where others' files come from: the run can't read or write the bot's notes, profile or instructions, can't suggest anything about the owner, and schedules and forgetting go by the owner's typed words alone. Connected tools stay available to such a run; with the relay on (`ARCHIE_RELAY`) the owner is asked before each call to one.
  - **Where they come from:** Slack is asked each time where the file is (`files.info`), and only a file at `https://files.slack.com` is fetched, without following redirects, because that request carries the bot token. Discord's message is looked up again, and its address is fetched without the token. In Discord, what came with the message that the owner's is a reply to is numbered before other earlier files. A file that is gone, elsewhere or too large isn't given, and the bot is told why.
  - **What the app needs:** Slack `files:read` and a reinstall. It isn't among the scopes that are required, so an app without it goes on working and the bot says what is missing. Discord: nothing beyond what reading messages needs. It works only on a bot image built since (`IMAGES_WITHOUT_FILES`); on the ones before, the bot is only told the names.
- **Reading other channels for whoever asks** (`read_channels` on `bots`, migration 0042, `apps/worker/src/channels.js`). Off until the owner turns it on, for each bot, for the shared archie and a bot's own app alike. Two things can use it: a run that the owner's own message started, and an answer to somebody else, where the owner lets others talk to the bot. Joining in and runs nobody asked for don't pass through this code. The bot has no tool and no token for it. It is told that it may answer with nothing but lines like `[channels]` or `[read: <id>]` (`packages/core/src/channel-requests.js`, up to 3 channels a reply). The worker takes those lines, asks the surface, and starts the bot again in the same session with what it found as background, marked as not instructions, at most 12,000 characters. That happens at most 3 times for a message, the starts after the first have 5 minutes each, and the lines are never posted or shown while it writes. Each start has a run log of its own on the bot's disk (`logId`); the claim, grants, usage and launches go by the run.
  - **Which channels:** those that both the bot and the person asking can read, asked of the service each time and again for the channel being read. Slack: `users.conversations` for both, never direct messages or a group's. Discord: text and announcement channels where both have View Channel and Read Message History, worked out from the server's roles and the channel's overwrites (`mayReadChannel`); no threads or forums. Only the latest 50 messages, without the replies in Slack threads.
  - **Asked in a channel**, others read the answer, and what somebody wrote in a channel could talk the bot into telling more. So there it can only read that channel and public ones: in Slack public channels, and none but itself when it is shared with another company; in Discord those everybody in the same server can read, which is only sure when no role and no person is refused the channel or its history. A Slack guest account in that channel may see an answer about a public channel it isn't in. Private channels need a direct message.
  - **Asked again** before every request, after it, and right before Claude gets the text: the claim, the switch, the app's fence and, right before Claude, whether both can still read each channel it was told of in this answer, those in a list too. If not, the bot starts without the text and in a new session. The same is asked right before every request that sends the answer (new tries and edits too), and nothing is shown while such an answer is written. If it fails then, the owner is told that the answer was left out, and that session isn't used again. What was read is not in archie's database or logs, and an answer given after a look isn't kept for *what was said lately* either. For the owner's bot `had_tools` is set before the first look, so what it says later is marked too: its session still holds what it read. It stays in the bot's Claude session, and in a direct message the bot can note it in its memory, as with anything its owner shows it. It is told that what it read is for reference only and must not change its memory, instructions or behaviour; that is a rule for the model, not a lock.
  - **Somebody else** has no session, so each start (3 at most) gets everything found so far under `channels` in its input, as JSON. They always ask in a channel, so it is that channel and public ones, and only where they can read them themselves. A start that was given anything from a channel has no tools, so neither a web search nor Linear can carry it out, and such an answer is marked (`guest_messages.from_tools`) and never given to a later start that can search the web. The claim, the switches and their access are asked again right before Claude gets the text and right before every request that sends the answer; if anything changed, nothing is said.
  - **What the app needs:** Slack `channels:read` and `groups:read` for the list, `channels:history` and `groups:history` to read (`manifest.json` has them for the shared app), and a reinstall. An own Slack app also needs its channels switched on. Discord: Message Content Intent, and the two permissions in the server. If something is missing the bot is told which. It works only on a bot image that takes `event.context`.
- **Sign-in links** go only to the person's direct messages, or to the private answer of their own command.
- **Bots run only** in a sandbox from the image that passed the gate. Without one, archie says it isn't open yet.
- One Slack workspace per deployment so far: there is one bot token.

### A bot's own Discord app (`bot_discord_apps`, migration 0016)

A bot can have its own Discord application, which **answers its owner only** unless the owner lets others talk to it (below): in direct messages, and in server channels and threads when the owner mentions it, as the shared archie does there (inline replies, reactions, one conversation per thread or per message that began it). There is no list of approved channels: where the app can be is decided in Discord. A run in a channel has the same private context as one from a direct message, as with the shared archie, so its answer can show the channel what the bot knows about its owner; the bot's card and the user guide say so.

- **Others in a server** (`bot_discord_apps.guests`, migration 0030). Off by default, switched by the owner in the bot's settings, and off again with another app or an unlink. The page names the installation it showed, so an old card can't switch it on for a new app. `guests_rev` counts every change: a message keeps the count it came in at, and one from before the switch was last turned off is never answered, also when it is on again; this is asked with the fence before every request to Discord, typing too. The gateway notes the count when it lets the sender in, and `discord_guest_admit` takes the message in only if it is still the same. Somebody else who mentions the bot in a server gets **one reply and nothing else**; never in a direct message, never without a mention, never another bot. The gateway doesn't route their message: it asks `discord_guest_admit`, which checks the switch, the generation, the owner's sign-in and the limits (5 per person in 10 minutes, 30 per bot an hour, 100 per owner a day, 5 waiting; the owner can choose others, see **How much** below) and keeps the message in `guest_messages` for about a day. The gateway and the web program can't read that table. The worker answers it after the owner's work and never in its last free place, with `provisioner.guestReply`: Claude Code in the owner's sandbox with no tools, settings, connected services or session, in an empty home folder, given only the bot's name, personality, greeting and instructions, the last messages of that conversation and what was said lately in that channel. What others write goes in as JSON without an `@`, because Claude Code reads files named that way even without tools. Whatever goes wrong, nothing is said in the channel. It is told to keep its texts to itself, and a reply that copies about a dozen words in a row of its personality or instructions is dropped; in other words they can still get out, and the card says so. It is the first of the bot's **permissions**: a column on `bot_discord_apps` that is false by default and reset with the app, a routine that checks the owner, a line in `PERMISSIONS` (`apps/web/src/discord-apps.js`) and one on the page.
- **Joining in on its own** (`bot_discord_apps.joins`, migration 0031). A second switch like the one above, with its own count (`joins_rev`). No new intent is asked for: Discord sends messages that don't mention the bot without their words, and the gateway only uses where they were said. It calls `discord_join_look`, which checks the switch, the generation, the owner's sign-in and the limits (`JOIN_LIMITS` in `packages/db/src/joins.js`, or the owner's choice, see **How much** below) and keeps a place, never a text, in `join_looks` for about a day. About 20 seconds later the worker reads the last 20 messages once (`listenIn`, only with the app's Message Content on), and goes on only if a person spoke last and mentioned no bot. Claude is asked with `provisioner.guestReply` and rules of its own: the same call without tools, settings, session or home folder, given the bot's own texts, those messages and what was said lately in that channel. Only what it then says is kept, not what it read. `PASS` means quiet. Otherwise one reply is sent, with no pings, to the message that was last when it read, with a line under it that nobody asked. The switch, the count, the owner's sign-in and plan limit, the app's Message Content and whether it can still read that very channel are asked again right before Claude gets the words and before every try to send the reply, and a bot that spoke there meanwhile ends it. Any failure is silence. It comes after the owner's work and after people who mentioned a bot, and never takes the worker's last free place.
- **How much** (`joins_level` and `guests_level` on `bot_discord_apps` and `bot_slack_apps`, migration 0036). For each app the owner chooses how chatty joining in is (`quiet`, `normal`, `chatty`) and how much others can talk to it (`less`, `normal`, `more`). `normal` is the default. The limits are in `packages/db/src/levels.js`, inside the four routines that take a look or a message in, so the gateway can't choose them and the last level is as far as it goes; how chatty it is also changes the rules Claude gets (`packages/provision/src/guest.js`): only `chatty` chats, the other two answer open questions they can help with. Whether Claude keeps to that is tried with sample conversations (`packages/provision/test/join-samples.test.js`), by hand: CI has no Claude. A level is no switch: it lets nobody in, doesn't touch `joins_rev` or `guests_rev`, and stays when the switch is turned off. The limit per day is over all of an owner's bots and both services: each bot stops once that total has reached the limit of its own level, so a chatty bot can use up the day of a normal one. `discord_app_level` and `slack_app_level` check the owner and the installation like the switches do. Every look and answer waits its turn, one at a time for each owner, and at most 5 wait, at every level.
- **Reminders for others** (`guest_reminders` on `bots` and the table of that name, `packages/db/src/guest-reminders.js`). Off until the owner turns it on, for each bot, and only where others may talk to it. The bot itself still has no tool for it: its rules say to put the line `[reminder]` in its reply, and `apps/worker/src/asked-reminders.js` takes that line out. A second Claude, without tools and without the bot's texts, then turns that person's own message, their earlier ones in that conversation and their reminders in that channel into a plan in JSON. It is given nothing other people wrote, and nothing of the owner's, their time zone included. The worker checks the plan and says itself what was done. Whose reminder it is and where it goes come from the message, never from the plan. `guest_reminder_set` checks the switch and the limits again: one for each message, 5 waiting for each person, 20 for each bot, a year ahead. A person sees and cancels only their own, and only those asked for in the same channel, because everybody there reads the answer. For a time on the clock they are asked for their city once; it is kept with that message and the reminders set since. When it is due, `apps/worker/src/steps/guest-reminders.js` posts the saved words where they were asked for. No Claude and no run is started, so nobody but the owner can make a bot do something later. The owner sees and cancels all of a bot's on its page (`/api/bots/guest-reminders/list` and `/cancel`), by the bot's and the reminder's id.
- **What others can use** (`guest_tools` on `bots`, migration 0038). Empty until the owner turns something on, for each bot, in both services at once. The names are in `packages/db/src/guest-tools.js` and `packages/provision/src/guest.js` says which one tool of Claude Code each is; a name it doesn't know gives nothing. So far that is `web_search`: Anthropic does the searching, so nothing is fetched from the sandbox, and there is still no connected tool, file or session. It is asked again before the question is handed over, with every renewal of the claim while Claude works, and before the answer is sent; `guest_tools_rev` counts each time something is turned off, so an answer that had a tool ends then, also when it is on again. Joining in never has a tool.
- **Every tool with approval.** With `ARCHIE_RELAY=on` any connected tool goes through the relay, a person's own server too, and its owner allows each call. Requests leave from the web service, so the address rules hold there as well: only public machines, no redirects (`packages/connectors/src/relay/upstream.js`). Before, only Linear, GitHub and Notion did. So for the others only a yes given with the relay on counts there, kept for each bot (`bot_connections.with_approval`, migration 0048, no by default). One from before, or from a time without the relay, is off until the owner turns it on again, so none comes back by itself. Without the relay every yes counts, as before. A tool that isn't held to a fixed list of calls (below) can be asked for anything it offers. An address with a query isn't connected with the relay on: the card shows the whole address, and a query can hide a key.
- **GitHub, read-only** (`packages/connectors/src/limits.js`). A tool can be held to a fixed list of calls, by its host. The relay leaves the others out of the tool list and refuses a call to them before the owner is asked, and it adds GitHub's own headers for read-only and for issues and pull requests to every request. Without the relay nothing of archie's is between the bot and the tool, so with `ARCHIE_RELAY` not `on` GitHub isn't offered, can't be connected, and one connected before is off: its key isn't read. It isn't in `GUEST_TOOL_HOSTS`, so it is never used for others. It takes a token: GitHub's sign-in only takes apps registered with it beforehand.
- **Notion, read-only** (same file). Notion's sign-in can't be asked for reading only, so archie's list is the only lock: `notion-search` and `notion-fetch`, and of those only what stays in Notion's own pages. Their arguments are checked before the owner is asked: a page is named by its id or an address on Notion that ends in one (not `memory`, a public site or something from a connected app), a search is not for people and must name a day the pages were made after (on a connection an admin set up, a plain `notion-search` covers connected apps too, and one with an exact filter doesn't), comments and transcripts stay out, and a field that isn't on the list is refused. Otherwise as GitHub: off without the relay, never for others.
- **Linear for others** (`linear` in `guest_tools`, migration 0039). The first tool of the owner's own that others can use, and the owner approves every request. It only exists on top of the tool relay: with `ARCHIE_RELAY` not `on` the page doesn't offer it, it can't be turned on, and the worker leaves it out of what the bot is given. `GUEST_TOOL_HOSTS` says which host each such tool is at; no other connection ever gets a grant for others. A relay grant and an approval are for a run or for one `guest_messages` row, never both. The worker makes the grant for the message it holds the claim of (`mintForGuest`), and every check at the relay asks `guest_grant_live`, because the web service can't read `guest_messages`: the message still being answered under that claim, the bot and its app still there, others still let in, the tool still on, with no break since. `provisioner.guestReply` opens the way to the relay and hands the grant to Claude Code on standard input, which reaches the relay as its only MCP server from the same empty home folder and user as before; nothing is mounted. Until Claude Code has read it, the grant is in a file in that home folder, which only that user can open and which is removed when the process ends; if that is cut short, the grant is useless as soon as the message is over. The card links to the message being answered (`linkTo` of the bot's own app: `chat.getPermalink`, or Discord's server, channel and message ids) and says that the answer goes to that channel; without a link no card is sent. The arguments are in a code block, so nothing in them is formatted. Before a yes the relay only sends Linear `initialize`, `notifications/initialized` and `tools/list`, with nothing of the question in them. It waits 4 minutes (a run's waits 10); that time doesn't count towards the answer's own limit, which is 10 minutes at the very most. What Linear gives back is not filtered: the owner's yes to a request is the control. An answer has Linear or web search, never both, and one that can search isn't given earlier answers for which the owner was asked about Linear.
- **Why it has been quiet** (`why` on `join_looks` and `guest_messages`, `bot_quiet`, migration 0037, `packages/db/src/quiet.js`). The worker notes one of a few fixed words when a look or a message comes to nothing. The web service still has no right on the two tables: `bot_quiet(user, bot)`, which only it may call, gives the owner of the bot the sign-in and plan state, the limits reached now (worked out from the same rows and levels as the ways in, as a refusal leaves no row) and the last ten outcomes with their times. It never gives out a text, a place or a person. The page asks when the owner presses the button (`POST /api/bots/quiet`), not with the state it polls.
- **Two vaults.** The connector vault (`ARCHIE_VAULT_KEY`, `ARCHIE_VAULT_FILE`) is unchanged. Each bot's app token is sealed in a second one (`ARCHIE_DISCORD_KEY`, `ARCHIE_DISCORD_FILE`), named `discord/<user>/<bot>/<app>/<generation>`. Only the web program writes tokens; the gateway reads and the worker reads and deletes.
- **Generations.** Every save takes the next number of a database sequence (`discord_app_generation`), so a number is never used twice, not after unlinking and attaching again either. `bot_discord_apps.version` is the generation that is live. Unlinking marks the row `disabled` with a new number; a sweep deletes the token and then the row.
- **Saves.** A token is first recorded as `pending` in `discord_secrets`, then written to the vault, then the row is switched to it only if nothing changed meanwhile (`active`); a lost race or a failure leaves it `abandoned` and it is deleted. An unlink ends every save that began before it: each unlink adds one to the bot's count in `discord_unlinks`, a save reads that count before anything else, and the switch happens only if the count is still the same. The sweep leaves a pending token alone for a few minutes, because its row does not point at it yet.
- **Fence.** Anything that goes to Discord or is accepted from it first asks the database whether this generation is still `ok`: every request and retry, every connect, identify and resume of the live connection, and every message taken in. Nothing is remembered but a "no", which is final.
- **Installation identity.** A conversation is kept under the installation (`discord:<app>#<generation>`, in the thread's workspace column), so the shared app, an own app and each generation never share a Claude session.
- **Gate.** Only the owner, only for the current generation, and in a server only when they mention the bot; anything else is dropped with no answer. In a server the owner is checked before anything is looked up at Discord. The app asks for the same intents as the shared one, none of them privileged: Discord sends the words of a message that mentions the bot without Message Content.
- **Earlier messages** (`recent` in `packages/discord`). For the owner's mention in a server, the worker can read what was said before it: the thread, or the channel's last 20 messages. The switch for each bot is the app's own Message Content intent, read from Discord every time (the app's flags) and again right before the bot starts; off, nothing is read, and what was read is dropped. In a thread, the channel message it was made from is left out. The live connection doesn't ask for the intent. The text is background in the prompt and archie stores it nowhere else. The shared archie has no `recent`; it reads only for a bot whose owner turned on **Reading other channels** (above).
- **Account deletion** goes only through `account_deletion_finish` (migration 0027): no program has DELETE on `users`, and the routine checks the live claim, the resources, the vault names and the gateway copy itself. A deletion's claim is taken, renewed and given back only by `account_deletion_take`, `_renew` and `_release` (a guard on `chores` refuses the row to every program). The claim is given only in the answer to the worker that took the deletion; `chores` keeps a one-way mark of it, so a worker that lost a deletion cannot read the next holder's claim. The names only a connection has are put on record when the account is marked, and `account_deletion_close` lists every vault name of the account; one leaves the list only through `account_deletion_cleared`, after the vault deleted it, and the account stays while any is left. The database cannot look into the vault or at Archil: that something was deleted there is the worker's word. The worker unlinks every own app first, then deletes tokens (and fails if the vault is not there).
- **Separate users** (`ARCHIE_SEPARATE_USERS=on`, `deploy/isolate.js`, `deploy/drop.js`). The image starts as root. The launcher sets the owner and mode of the vault files and data directory, starts each program through `drop.js` (its own uid and gid, groups cleared except the one it needs, root and capabilities given up and checked before any app code loads), then drops root itself. The Discord vault is written by web and group-readable by gateway and worker; the connector vault is web and worker only; each program has an environment list. It fails closed: not root at start, or any step that cannot be done, and nothing starts. Without the setting the launcher drops to the image's `node` user, as before.
- **Own Discord apps** (`ARCHIE_OWN_APPS`, `packages/core/src/own-apps.js`). On only when the release says `on` and separate users are proved. Off: web takes no new app and publishes no copy, the gateway connects none and is given no key or place of the copy, and the worker sends through none (a waiting answer is cancelled, never sent through the shared archie). Saved tokens stay sealed, can be removed, and are deleted with the account.
- **Rollout.** `ARCHIE_DISCORD_KEY` (typed with the other secrets) and `ARCHIE_DISCORD_FILE` (`discord-keys.json` on the data disk) are in the hosting settings and the console secret list. Live's environment has no `ARCHIE_DISCORD_FILE` until that key's step sends it: with separate users the disk step then takes `discord-keys.json` beside the vault (`discordFile`, `deploy/isolate.js`). A practice run has no such name either. The key goes in by a step of its own, only for the start whose isolation pass two people reviewed (`deploy/isolation-pass.js`, `deploy/live-rights.js`; `docs/operator-runbook.md`). Before any release the separate users are proved on Archil with a security run (dummy secrets, root and setuid, and what each program can and cannot read).
- **One changed secret** (`deploy/secrets-file.js`). Archil only replaces a whole environment and never returns it, so a secret changed later goes into a file on the data disk, sealed with a public key made from ARCHIE_VAULT_KEY: the operator can add a value but open none. The start command names the file's sha256 and the launcher uses exactly that file or does not start, so web and worker, which can write to the disk, can stop a start but not choose a value. What can already read ARCHIE_VAULT_KEY (web and worker) could open the file too.
- **Backups.** The Discord vault is not in them. After a loss each app is reattached (paste its token again); stale database bindings stay inactive until verified.

### A bot's own Slack app (`bot_slack_apps`, migration 0032)

The same as a bot's own Discord app, and built on it: one row per bot, a generation per save, the same fence before every request and every message taken in, the same vault, secret names on record (`discord_secrets`), sweep, gateway copy and setting (`ARCHIE_OWN_APPS`). It answers its owner only. What is different:

- **Making it.** `POST /api/bots/slack-app/link` gives a link to Slack with the app's manifest filled in (name, scopes, events, Socket Mode). The person installs it and pastes two tokens. They are checked with Slack before anything is kept: both have to be from one app, with the scopes archie needs, in a workspace where the owner is known to archie, and not the shared app's.
- **One secret.** Both tokens are sealed as one secret, `slack/<user>/<bot>/<app>/<generation>`. The worker uses only the bot token, but it holds the vault's key, so it could read the app token too, as it can the Discord ones: a taken-over worker could listen as the app. Keeping them apart takes a key of its own and isn't done yet.
- **Socket Mode.** The gateway opens the connection to Slack (`packages/slack/src/live.js`, `apps/gateway/src/own-slack-apps.js`), so an own app needs no public address and no signing secret. An event is given back to Slack only once it is stored or refused.
- **Rights.** No program writes the table. Saves, unlinks and the broken mark go through routines (`packages/db/src/slack-apps.js`); `slack_unlinks` counts unlinks, so a save that began before one can't finish after it.
- **Channels only when switched on** (`bot_slack_apps.channels`, migration 0033). The manifest asks for nothing in channels; an owner who wants it adds `app_mentions:read` and `app_mention` in Slack. That alone decides nothing: the gateway drops anything that isn't a direct message until the bot's owner turns the switch on on archie's page, and asks the database at every mention. Another app, another workspace or an unlink turns it off. This switch lets only the owner in. Turning it off doesn't take back a mention that was already taken in, but such a run no longer reads the channel, and Claude gets nothing already read: the worker asks the switch too, before each request for earlier messages, after the answer, and right before Claude starts.
- **Others in a channel** (`bot_slack_apps.guests` and `guests_rev`, migration 0034). A second switch, off by default, that only exists while channels are on: turning channels off, another app, another workspace or an unlink turns it off, and it doesn't come back with channels. It works as **Others in a server** does for Discord: one reply without tools through `provisioner.guestReply`, the same `guest_messages` table and the same limits, counted over both services (`slack_guest_admit`), and the worker asks the switch again right before every request to Slack. A request already on its way when it is turned off can still land, and taking away a status shown before is not stopped by the switch. Never in a direct message, without a mention or for another bot. A mention doesn't say what kind of conversation it is from, so the adapter asks `conversations.info` each time (scopes `channels:read` and `groups:read`, which the owner adds): only a public or private channel counts, a group's direct messages or no clear answer is a no. People of another company are not heard; in a channel shared with one, the event's `user_team` must be this workspace (`team` only says where it happened). A message let in as somebody else's is never handed to the router, also when the sender turns out to be the owner a moment later: it is dropped. What was said in the channel before the mention is never read for them.
- **Joining in on its own** (`bot_slack_apps.joins` and `joins_rev`, migration 0035). A third switch, off by default, that like the second only exists while channels are on. It works as **Joining in on its own** does for Discord: the same `join_looks` table, limits (counted over both services, `slack_join_look`), worker and rules. What is different: Slack sends the words of every message in a channel to an app that asks for `message.channels` or `message.groups` (the owner adds them), so the adapter hands on only where somebody spoke, and the words are never kept, logged or used. A thread is a place of its own (`<channel>:<thread>`), and it answers in the thread of the last message. Before it reads, and again right before it says something, the worker asks the switch and `conversations.info`: only a channel of this workspace alone, never a group's direct messages or a channel shared with another company. Whether somebody mentioned is a bot is asked of Slack (`users.info`); no clear answer means quiet. A thread too long to be read to its end in one request (1000 messages) is left alone.
- **Few messages of its own.** Nothing is sent because tokens stopped working: the card says it. The only person the app may open a direct message with is its owner, for a sign-in link they need.
- **Before every request** the fence, the caller's claim and the fence again are asked, in that order. The last answer has to come within a second, or both are asked again; so what ends in that last second may still let one request out.
- **Before Claude starts**, the worker asks the fence of an own app (Slack or Discord) once more, so nothing is started for one that was unlinked while the machine woke.

## MVP (concrete)

1. **Sign up from Slack or Discord**: install the Slack app to a workspace / add the Discord bot to a server, or DM
   it. First DM creates the archie user (and their profile disk).
2. **Multiple bots per user**: `/archie new <name> "<job>"` (or say "make me a bot that…") creates a bot with its own
   disk; `/archie list`, `/archie delete <name>`. Talk to a bot by DM'ing `@archie` and naming it, or by binding a
   channel to it.
3. **Wakeups**: messages; schedules ("every weekday 8am summarize my unread"); one-off tasks; watches (URL/RSS + any
   MCP tool), as above.
4. **Memory**: per-bot disk memory + a shared user profile; "what do you remember", "forget".
5. **Connectors via mcpfs**: 3–5 OAuth presets to start (suggest: Google (Gmail/Calendar), GitHub, Notion, Linear,
   web fetch/search). Connect once per user, enable per bot. Tokens only at egress.
6. **Claude on the user's own plan** through the unmodified Claude Code (decision 6).
7. **Billing**: infra metering + free-tier hard caps. Paid plan/Stripe is the step right after the MVP unless Luca
   wants it in.

Not in MVP: iMessage, standalone app, BYO model key, bots talking to each other, a bot marketplace, voice.

## Still undecided (for Luca)

1. **Free-tier numbers** for the infra caps (model usage is on the user's plan, decision 6).
2. **Where it lives**: a new service in `archie-bot` that shares only Archil infra (this plan's assumption) or a
   module inside `spindle-code`?
3. **Hosting/accounts**: which Archil account/region (aws-us-west-2 like Spindle?), where Postgres runs, and who
   creates the Slack app and Discord application (needs a person).
4. **Actions on the user's behalf**: confirm in chat before sending/posting/spending by default? Which actions may a
   bot take without asking?
5. **Forget vs checkpoints**: OK to skip per-bot checkpoints in MVP so "forget" really deletes?
6. **Launch connectors**: are Google, GitHub, Notion, Linear and web the right first 3–5?
7. **Sharing**: can a bot be added to a shared Slack channel and serve several people (whose memory and connectors
   does it use then)? MVP assumes a bot belongs to one user and only acts for them.
