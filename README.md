# archie-bot

Personal bots that sleep, wake on a message, a schedule, a task or a watched change, and live in Slack and
Discord. Each bot has its own Archil disk and shares a profile of its user with the user's other bots.
See [docs/architecture.md](docs/architecture.md) for the design and the decisions behind it.

Status: build step 3. `archie-cc-run` runs one bot event through Claude Code on the user's own login ([runtime-cc/README.md](runtime-cc/README.md)); no chat surfaces or provisioning yet. The step-2 runtime ([runtime/README.md](runtime/README.md)) is frozen.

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

## Migrations

Plain SQL in `packages/db/migrations/NNNN_name.up.sql` and `NNNN_name.down.sql`; every migration needs both.
Each runs in its own transaction, and an advisory lock stops two migrators from running at once. `status`
is read-only. `down` rolls back one migration unless given `--steps N` or `--all`; any other argument is an
error, checked before connecting. Enumerated
columns are `text` with a `CHECK`, kept in sync with the constants in `packages/core/src/types.js` (a test
compares them).

## Not configured yet

Archil account/region, the Postgres host, the Slack app, the Discord application and billing are still
undecided. Their settings are empty placeholders in `.env.example`; services start without them, and
`/healthz` lists which are missing (names only, never values). Keys are never read from files in deployed
environments: they're injected at egress.
