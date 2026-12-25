# @archie/provision

Archil provisioning for archie-bot (plan step 4). For each user, it creates and deletes:
- a home disk (`~/.claude`, the user's Claude login);
- a profile disk;
- one disk per bot;
- one sandbox that mounts them all and runs `archie-cc-run` for each bot.

```js
import { createArchilApi, createPgStore, createProvisioner, buildSandboxImage } from '@archie/provision';

const api = await createArchilApi();              // ARCHIL_API_KEY (Spindle Keys) + ARCHIL_REGION
const imageId = await buildSandboxImage(api);     // once per image change; reuse the id
const prov = createProvisioner({ api, store: createPgStore(db), imageId });

await prov.provisionUser(userId);                 // home + profile disks, sandbox
await prov.seedProfile(userId, 'index.md', text); // trusted writes to the profile
await prov.addBot(userId, botId);                 // bot disk, remount (stop + cold start)
const { result } = await prov.runBot(userId, botId, { event, onText });
await prov.pauseUser(userId);                     // resumeUser, removeBot, deleteUser

// Step 5 (src/claude-login.js). No bot runs meanwhile. Refused unless the sandbox's image is `approvedImageId`.
const term = await prov.openLogin(userId, { cols, rows, onOutput, signal }); // `claude auth login` only; term.done
await prov.checkClaude(userId);                   // one request, no tools → { ok, reason }
await prov.applyClaudeKey(userId);                // own API key: added by the sandbox's egress policy, never inside
```

| Guest path | Disk | Notes |
|---|---|---|
| `/mnt/archil/home` | `archie-h-<user>` | HOME for runs; only this sandbox ever mounts it |
| `/mnt/archil/user` | `archie-u-<user>` | the shared profile, mounted read-only; trusted code writes it with `seedProfile` |
| `/mnt/archil/bots/<bot id>` | `archie-b-<bot>` | the bot's cwd |

## Guarantees and how they're tested

| Guarantee | Test |
|---|---|
| Disks and sandboxes are created once; their ids are recorded right away | `provisionUser`, `addBot` (fake Archil + memory store); pg store test |
| Only recorded resources are touched. Every disk and sandbox involved is checked against its name and labels before the first change | ownership-guard and wrong-owner tests |
| Success means running with exactly the expected mounts; a bot's disk is deleted only after that | failed-state test |
| Nothing is picked by listing | the home-disk test checks every call |
| The home disk is mounted only by the user's sandbox, at `/mnt/archil/home` | the home-disk test |
| Runs exec as `archie`, each in its own cgroup (`sandbox/run-group`), with every argument shell-quoted | `runBot` test, adapter test |
| The real `archie-cc-run` works with the argv the provisioner sends, each bot on its own disk | `local-run.test.js` |
| Ending a run kills exactly its processes, detached ones included, and a late start is refused | `run-group` test on real cgroups (needs root: runs in CI) |
| Mount changes wait until a run is confirmed over. If it can't be, `runBot` reports it as unresolved, and pause, add, remove, delete and that bot's next run throw `UnresolvedRunError` until a later call confirms it | concurrency, `onText`, broken-connection and unresolved-run tests |
| That survives a worker restart: each launch is recorded in `run_launches` with its sandbox id before the exec, and only evidence from that sandbox clears it | restart, changed-sandbox and store-failure tests |
| A paused sandbox is resumed only if its mounts and disks check out | paused-sandbox test |
| Mount requests have the shape Archil takes | adapter test with the real SDK against a local server |
| Deleting a user leaves nothing behind | delete test, repro dry run |

The fake (`src/fake-archil.js`) enforces the Archil rules this code relies on: exclusive mounts, mounts changing
only on a cold start, state transitions, and delete only when stopped.

## Needs a test Archil account (not run in CI)

- **Repro** (`scripts/provision-repro.mjs`): creates a user with 2 bots, runs the fake-claude runner in the
  sandbox for each, pauses and resumes, stops and starts, then deletes everything and checks nothing is left. It
  reports timings, including cold wake (resume) and cold start. `--fake` runs it against the in-memory fake;
  CI does that. One run gets 15 MB of files, the most a message can bring: they must arrive unchanged and be gone afterwards.
- **Hard gate** (`scripts/sandbox-gate.mjs`): provisions a throwaway user with two bots through the production code,
  then runs step 3's mock-API policy test there as `archie`, on the real mounts, with a fake login. It passes only
  if the test leaves evidence (`src/gate.js`) that Bash worked and that every denial was enforced; an exit code
  alone isn't enough. The key evidence is a probe script that Bash runs from the bot's disk, whose paths the hook
  and rules can't see. Inside Claude's Bash sandbox it must fail to read the sibling and the login; run directly by
  the same user, it must succeed, so the refusal is the sandbox's doing. Until it passes, no bot gets a real login with Bash.

Both run through `scripts/shared-account.mjs`: a local guard
(`scripts/lib/archil-guard.mjs`) holds the key, allows only the planned names to be created and only this run's ids
to be changed, and stops on any unclear create. The scripts refuse to reach Archil without it.
Every command they send into the sandbox first checks, from the inside, that only this run's disks are mounted
(`scripts/lib/mount-check.mjs`).

```sh
# runs the gate, then the repro if it passed; needs ARCHIL_API_KEY
node --use-system-ca packages/provision/scripts/shared-account.mjs run --plan PLAN.json --plan-sha256 HEX --commit SHA
```

## Not verified yet (needs the key)

- Archil's real behaviour for:
  - `rootAttrs` ownership of mounted disk roots;
  - running as `user: 'archie'`;
  - `seedProfile` writes (file owner, and showing up in a sandbox that already has the profile mounted);
  - the deny-by-default egress policy alongside disk mounts (the docs don't say whether FUSE mounts go through
    the firewall);
  - Dockerfile builds with this context.
- Whether the guest lets root create and kill cgroups (v2) under `/sys/fs/cgroup`; if not, every run fails to start.
- Whether bubblewrap can make user namespaces in Archil's guest kernel. That is the gate.

## Rolling back migration 0002

The down migration refuses while any user has a recorded home disk or sandbox, because those ids are the only link
to resources that keep existing (and costing) in Archil. Delete the users' resources first, or export the ids and
clear the columns; the SQL is in `packages/db/migrations/0002_provision.down.sql`.
