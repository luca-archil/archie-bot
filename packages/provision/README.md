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
await prov.addBot(userId, botId);                 // bot disk, remount (stop + cold start)
const { result } = await prov.runBot(userId, botId, { event, onText });
await prov.pauseUser(userId);                     // resumeUser, removeBot, deleteUser
```

| Guest path | Disk | Notes |
|---|---|---|
| `/mnt/archil/home` | `archie-h-<user>` | HOME for runs; only this sandbox ever mounts it |
| `/mnt/archil/user` | `archie-u-<user>` | the shared profile; read-only to bots through runtime-cc's rules |
| `/mnt/archil/bots/<bot id>` | `archie-b-<bot>` | the bot's cwd |

## Guarantees and how they're tested

| Guarantee | Test |
|---|---|
| Disks and sandboxes are created once; their ids are recorded right away | `provisionUser`, `addBot` (fake Archil + memory store); pg store test |
| Only recorded resources are touched, and only after their name and labels match | ownership-guard test |
| Nothing is picked by listing | the home-disk test checks every call |
| The home disk is mounted only by the user's sandbox, at `/mnt/archil/home` | the home-disk test |
| Runs exec as `archie` with every argument shell-quoted | `runBot` test, adapter test |
| The real `archie-cc-run` works with the argv the provisioner sends, each bot on its own disk | `local-run.test.js` |
| Mount changes wait for running runs; concurrent runs share one wake-up | concurrency test |
| Deleting a user leaves nothing behind | delete test, repro dry run |

The fake (`src/fake-archil.js`) enforces the Archil rules this code relies on: exclusive mounts, mounts changing
only on a cold start, state transitions, and delete only when stopped.

## Needs a test Archil account (not run in CI)

- **Repro** (`scripts/provision-repro.mjs`): creates a user with 2 bots, runs the fake-claude runner in the
  sandbox for each, pauses and resumes, stops and starts, then deletes everything and checks nothing is left. It
  reports timings, including cold wake (resume) and cold start. `--fake` runs it against the in-memory fake;
  CI does that.
- **Hard gate** (`scripts/sandbox-gate.mjs`): runs step 3's mock-API policy test inside a throwaway sandbox built
  from the real image, as `archie`, with `ARCHIE_CC_REQUIRE_BASH=1`. It passes only if Claude Code's Bash sandbox
  starts and every Bash denial is an enforced path denial. Until it passes, no bot gets a real login with Bash.

```sh
ARCHIL_API_KEY=… ARCHIL_REGION=aws-us-east-1 node packages/provision/scripts/sandbox-gate.mjs --out gate.log
ARCHIL_API_KEY=… ARCHIL_REGION=aws-us-east-1 node packages/provision/scripts/provision-repro.mjs --out repro.json
```

Set `ARCHIE_SANDBOX_IMAGE_ID` to reuse a built image.

## Not verified yet (needs the key)

- Archil's real behaviour for:
  - `rootAttrs` ownership of mounted disk roots;
  - running as `user: 'archie'`;
  - the deny-by-default egress policy alongside disk mounts (the docs don't say whether FUSE mounts go through
    the firewall);
  - Dockerfile builds with this context.
- Whether bubblewrap can make user namespaces in Archil's guest kernel. That is the gate.
