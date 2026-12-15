# archie-bot architecture

Copied from Lead's plan (v2, 2026-12-15) so the decisions live with the code. Update this file when a decision
changes. "Spindle" refers to `luca-archil/spindle-code`, whose infrastructure patterns archie-bot reuses; archie-bot
is assumed to be a separate service (undecided item 2 below), so nothing here imports Spindle code.

## Repo layout

| Path | What | Built in |
|---|---|---|
| `packages/core` | Domain types (User, Identity, Bot, Connection, Trigger, Run), `Surface` and `Provider` interfaces, config loading | step 1 |
| `packages/db` | Postgres schema as plain-SQL up/down migrations, migrator + CLI | step 1 |
| `apps/gateway` | Stateless HTTP service for chat surfaces (health check only so far) | step 1 stub; Slack 4, Discord 5 |
| `apps/worker` | Queue consumer that wakes bot sandboxes and runs the runtime (stub) | step 1 stub; 3–4 |
| `runtime` | Headless agent loop that runs inside a bot's sandbox: file tools scoped to the two disks, budgets, run logs, Anthropic provider ([runtime/README.md](../runtime/README.md)) | step 2 |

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
| 5 | Runtime | Claude by default (Agent SDK style); room for other providers later. Infra reuse matters most | Headless Agent SDK loop behind a `Provider` interface; reuse Spindle concepts, not its terminal/tmux runtime |
| — | Billing | Still open, so we propose a default (below) | |

## Billing: proposed default (needs Luca's OK)

- **The platform pays and meters.** archie-bot holds one Anthropic API key, injected at egress like Spindle secrets
  (it never enters a VM). Every run records model tokens, sandbox vCPU/GiB-hours and serverless calls (Spindle's
  `archil-cost.mjs` already reads sandbox usage), plus disk GB per bot.
- **Free tier with hard caps.** For example: 3 bots, about $2 of usage a month, watches at least 15 min apart. When the
  cap is hit, the bot says so in chat and skips scheduled runs; it never bills past the cap.
- **Paid plan = monthly credits** (Stripe), with the same meter and a per-user daily ceiling as a safety net.
- **Bring your own key (later):** a user's own Anthropic/OpenAI key, stored as their egress secret; those runs skip
  the model-token meter but still count infra.
- Why this default: a public product can't ask everyone for an API key on day one, and the caps keep abuse
  bounded. The meter is needed for both options anyway.

## Architecture

```
Slack / Discord ──► Gateway (stateless HTTP/WebSocket service)
                     │  identity map: (surface, workspace, user) → archie user; (channel/DM, @mention) → bot
                     ▼
                  Control plane: Postgres (users, bots, connections, triggers, runs, usage) + a job queue
                     │  wake(bot, event)
                     ▼
                  Bot sandbox (Archil, small, paused between runs)
                     ├─ runtime: headless agent loop (Claude Agent SDK; Provider interface)
                     ├─ /mnt/archil/bot      this bot's disk: AGENTS.md (job + persona), memory/, workspace/, runs/
                     ├─ /mnt/archil/user     the user's shared profile disk (what all their bots know about them)
                     ├─ /mcp/<connector>/    mcpfs mounts for this bot's connectors (keys/OAuth tokens at egress)
                     └─ heavy tools → ephemeral large exec VMs (same disks), as Spindle's relay does
                     ▼
                  reply/stream ──► Gateway ──► the thread it came from (or the bot's home channel for scheduled runs)
```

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
| Claude Code/Codex in tmux, driven by typing, read from JSONL | `src/session.mjs`, `src/feed.mjs` | **Not reused.** A headless loop fits a chat bot better |
| GitHub sign-in + allowlist, single-host state.json | `src/auth.mjs`, `src/store.mjs` | **New**: sign-in through Slack/Discord OAuth (+ email for the app later); Postgres |
| Chat surfaces | Spindle web page | **New**: Slack app + Discord bot adapters behind one interface |
| Watches | none | **New** (see below) |
| Memory layout + "what do you remember / forget" | free-form `memory/` | **New** |

### Lifecycle of a run (wake → work → sleep)

1. A trigger arrives: **message** (DM or @mention), **schedule**, **task** (a one-off "do X by Friday", stored as a
   trigger), or **watch** (a change was detected).
2. The control plane enqueues `run(bot, event)`. There is one run at a time per bot; later events queue up and are
   folded into the next run.
3. A worker resumes the bot's sandbox (or creates it the first time) and starts the runtime with the event, the
   bot's `AGENTS.md`, a memory digest and the list of connectors.
4. The agent loop works: Claude + tools (files on its disks, `/mcp/*`, exec VMs) until done or budget hit. Every
   run gets a token/time budget.
5. Output goes to the surface: a reply in the thread, or a post in the bot's home channel/DM for background runs.
   Run log written to `runs/<id>/` on the bot disk; usage written to Postgres.
6. Memory update step: the agent writes new facts to `memory/` (bot) and `profile/` (user disk), then the sandbox
   pauses.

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

- One sandbox per bot. It mounts only that bot's disk + its user's disk; never another user's.
- Egress: only the platform model API + that bot's connectors' hosts + an allowlist; secrets attached per bot.
- Content from chats, email and MCP is untrusted input (prompt injection). Actions that send, post or spend need a
  per-bot permission and, by default, a confirmation in chat.
- Per-user caps on bots, runs/day, watches, VM minutes and tokens.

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
6. **Claude by default** through a `Provider` interface (only Anthropic implemented in MVP).
7. **Billing**: metering + free-tier hard caps. Paid plan/Stripe is the step right after the MVP unless Luca wants it
   in.

Not in MVP: iMessage, standalone app, BYO model key, bots talking to each other, a bot marketplace, voice.

## Still undecided (for Luca)

1. **Billing default above**: OK with platform-pays + free-tier caps + credits plan? Free-tier numbers?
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
