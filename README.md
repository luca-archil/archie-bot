# archie-bot

Personal bots that sleep, wake on a message, a schedule, a task or a watched change, and live in Slack and
Discord. Each bot has its own Archil disk and shares a profile of its user with the user's other bots.
See [docs/architecture.md](docs/architecture.md) for the design and the decisions behind it.
People using archie: [docs/user-guide.md](docs/user-guide.md). People running it: [docs/operator-runbook.md](docs/operator-runbook.md).

Status: chat in Slack and Discord, sign-in, provisioning, tool connections, shared memory and schedules are in the code (`apps/gateway`, `apps/worker`, `apps/web`, `packages/*`). `archie-cc-run` runs one bot event through Claude Code on the user's own login ([runtime-cc/README.md](runtime-cc/README.md)). The step-2 runtime ([runtime/README.md](runtime/README.md)) is frozen. Which features are switched on in the hosted service depends on its release; see the operator runbook.

## Run it

Node 22.13 or later (`.nvmrc`). Vault writes and the vault tests use the util-linux `flock` command. The vault and
its adjacent lock file must be on the same filesystem shared by the web and worker processes.

```sh
npm install
npm test          # all tests; uses in-process PGlite, no Docker needed
npm run lint
```

With a local Postgres (Docker):

```sh
cp .env.example .env    # optional; defaults match docker-compose.yml
npm run db:up           # Postgres 16 on 127.0.0.1:5432
npm run migrate         # apply migrations
npm run migrate:status
npm run migrate:down    # roll back the latest one; add -- --steps N or -- --all
npm run dev:gateway     # GET http://localhost:8080/healthz
npm run dev:worker
npm run dev:web         # http://localhost:8081 (apps/web/README.md)
```

`npm start` (`deploy/start.js`) runs gateway, worker and web together behind one port, for hosts that give a service one
address and one start command. The Archil disk service uses this launcher with Archil's Postgres app. For local use, run
`npm ci`, configure Postgres and the settings in `.env.example`, then run `npm run migrate` and `npm start`. The launcher uses
environment variables supplied by its caller.

The `npm run` scripts load `.env` if it exists (Node's `--env-file-if-exists`); variables already exported in
your shell win over it. Running a file with plain `node` doesn't read `.env`: export the variables instead.

To run the tests against a real Postgres instead of PGlite, set `TEST_DATABASE_URL`. Each test creates its
own `archie_test_<random>` schema and drops only that, but use a database meant for tests anyway. CI uses a
separate `archie_test` database, and smoke-tests the migrate CLI on a clean one.

## CI

`.github/workflows/ci.yml` runs lint, the tests on a Postgres 16 service, and `scripts/migrate-smoke.sh`.
The tests are split over several machines that run at once; `TEST_SHARD=1/5 npm test` runs one machine's part.
`test/shards.js` splits them by how long each file took, so the machines finish at about the same time.

## Migrations

Plain SQL in `packages/db/migrations/NNNN_name.up.sql` and `NNNN_name.down.sql`; every migration needs both.
Each runs in its own transaction, and an advisory lock stops two migrators from running at once. `status`
is read-only. `down` rolls back one migration unless given `--steps N` or `--all`; any other argument is an
error, checked before connecting. Enumerated
columns are `text` with a `CHECK`, kept in sync with the constants in `packages/core/src/types.js` (a test
compares them).

## Discord application

Luca makes the application once in the Discord developer portal (discord.com/developers/applications, New Application).
Nothing here needs Discord's approval: archie asks only for the servers, server messages and direct messages intents.

1. **General Information**: copy the Application ID (17 to 20 digits) and the Public Key (64 hex characters). These two
   go into the private hosting settings as `DISCORD_APP_ID` and `DISCORD_PUBLIC_KEY`, both or neither. They are not secret,
   but the settings refuse any other shape.
2. **General Information, Interactions Endpoint URL**: `https://<archie address>/discord/interactions`. Discord sends a
   signed test request when it is saved, and archie answers it only if the signature checks against the public key.
3. **Bot**: Reset Token and copy it (three parts joined by dots). No privileged intent needs switching on.
4. **OAuth2**: copy the Client Secret, and add `https://<archie address>/auth/callback` as a redirect.
5. **Invite**: OAuth2, URL Generator, scopes `bot` and `applications.commands`, permissions Send Messages, Read Message
   History, Create Public Threads and Send Messages in Threads.

The bot token and client secret never go in the settings, which refuse them. With the Discord ids in the settings, the
secrets command asks for them with the others (`DISCORD_BOT_TOKEN`, `DISCORD_CLIENT_SECRET`), at the hidden prompts or the
one-time form, and refuses a malformed or reused one by name. Without them, Discord stays off and Slack is unchanged.

Who gets in on Discord, once it is on: nobody until their Discord user id is on the allowed list, as `discord:<user id>` in
`ARCHIE_ALLOWED_PEOPLE` (in Discord, turn on Developer Mode, then Copy User ID). The same person on Slack and Discord is two
entries. Tools (Linear, GitHub and the like) stay Slack-only until the same `discord:<user id>` is also added to
`ARCHIE_TOOLS_PEOPLE`, and that entry is refused unless the person is already allowed. Joining a Discord account to a
Slack one's profile is a separate step through the web page's add-account flow, not covered here.

## Settings left empty

The Archil region and the Slack and Discord application ids are empty in `.env.example`; the Archil key is not in the file at all (it comes from Spindle Keys), and the database address defaults to a local Postgres.
Services start without them, and `/healthz` lists which are missing (names only, never values). Keys are
never read from files in deployed environments: they're injected at egress.
