# archie operator runbook

For the person or agent that runs archie's hosting on Archil. Users should read [user-guide.md](user-guide.md). The design is
in [architecture.md](architecture.md).

This runbook has no keys, no IDs of real resources and no personal details, on purpose. Use your own settings and
record files. Where a value is a secret, it is written `<like-this>`.

## The rules that shape every step

- **Only touch what the team created, by the exact IDs recorded at creation.** Never change or delete anything that already
  existed on the shared account. The hosting code refuses anything not recorded as ours.
- **Plan first, then confirm.** Every hosting action has an offline `plan` that prints a fingerprint. The action runs only
  with `--confirm <that fingerprint>`. The fingerprint changes if anything about the action changes, so a plan is never
  reused.
- **Who must agree.** Setup, update, restore, clean-up and release need two members other than the runner to confirm it is
  safe. A security run (a probe or gate run, retain only, on a rehearsal key) needs only the lead's OK.
- **One Archil action at a time.** Never run a release, a secrets form, a clear-pending, a rehearsal, a gate run or a
  security run at the same time as another.
- **One feature at a time.** When a feature is live, hand it to the owner to test. Don't release the next one until they
  say it is good. Building it on a branch is fine.
- **Never print secrets.** That covers the vault keys, record seal, API keys, backup key, database addresses, passwords
  and chat tokens. Never ask for them in chat. A secrets form code goes only through the private need channel.

## The hosting commands

Run from a clean checkout of the commit you are releasing. `SETTINGS` and `RECORD` are your own files:

Actions: `create`, `update`, `clear-pending`, `adopt`, `secrets` and `restore`, plus `secret` and `secrets-file-off`
([One secret at a time](#one-secret-at-a-time)), `copy-backups` ([below](#backups-off-the-data-disk)), and `discord-key`, `discord-key-remove`
and `release-1-return` (all under [Release settings](#release-settings-deploylive-settingsjson), with `isolation-check`). In the examples below, replace `ACTION` with
exactly one of `create`, `update`, `clear-pending`, `adopt` or `copy-backups`; never type the choices together.

```sh
# offline plan (reads nothing from Archil; takes the local record lock)
node --use-system-ca deploy/archil-cli.js plan SETTINGS RECORD ACTION
node --use-system-ca deploy/archil-cli.js plan SETTINGS RECORD restore BACKUP
node --use-system-ca deploy/archil-cli.js plan SETTINGS RECORD secrets

# run it, with the fingerprint the plan printed
node --use-system-ca deploy/archil-cli.js ACTION SETTINGS RECORD --confirm FINGERPRINT
node --use-system-ca deploy/archil-cli.js restore SETTINGS RECORD BACKUP --confirm FINGERPRINT
node --use-system-ca deploy/archil-cli.js secrets SETTINGS RECORD --confirm FINGERPRINT            # hidden terminal prompt
node --use-system-ca deploy/archil-cli.js secrets SETTINGS RECORD --form PORT --confirm FINGERPRINT  # no terminal: web form
node --use-system-ca deploy/archil-cli.js plan SETTINGS RECORD secret NAME                        # one secret only
node --use-system-ca deploy/archil-cli.js secret SETTINGS RECORD NAME --confirm FINGERPRINT        # or NAME --form PORT

# read only
node --use-system-ca deploy/archil-cli.js status   SETTINGS RECORD
node --use-system-ca deploy/archil-cli.js diagnose SETTINGS RECORD IMAGE_ID
```

`BACKUP` is a completed backup's name (a UTC timestamp like `2026-01-02T03-04-05-678Z`). The backup name or the
`--form PORT` goes right after the record file, before `--confirm`. Without a terminal, `secrets` needs `--form`.

**Prefer the hidden prompts on a local terminal.** The `--form` fallback serves plain HTTP on all IPv4 interfaces by default.
The form code limits submissions but gives no transport encryption. Reach it only through the authenticated Spindle
Preview's protected HTTPS entry, and keep the raw port off public or untrusted networks.

**The first live create is not the end of setup.** It can pass its health check before any secrets are set. Signing in
is enabled only by a separate, confirmed `secrets` action afterwards. Don't tell users archie is open until that is done.

Things that catch people:

- Settings and record must be **outside the checkout** and private: mode `0600` for the settings file and `0700` for the
  record folder is recommended. The code rejects any group or other access (it checks permission bits, not the exact mode),
  or `plan` refuses with reason `UNCODED`.
- `update` needs a record whose `configured` is true (set only after the service's ready check passes), a backup key and a
  `migrationPolicy` of `backward-compatible`.
- The live service's environment changes only through `secrets`, `discord-key` and `discord-key-remove`. Each resends the
  whole environment, because reads never return it. `update`, `release-1-return`, `secret` and `secrets-file-off` send no environment.
- Keep the settings and record files off any shared channel.

## One secret at a time

`secret NAME` changes one live secret; nothing else is typed. NAME is ARCHIL_API_KEY, SLACK_SIGNING_SECRET,
SLACK_CLIENT_SECRET or SLACK_BOT_TOKEN, and with Discord on also DISCORD_BOT_TOKEN or DISCORD_CLIENT_SECRET.
ARCHIE_VAULT_KEY (it opens the file) and ARCHIE_DISCORD_KEY are not among them. Plan it, then run it with its fingerprint.

The new value is sealed with a public key made from archie's own ARCHIE_VAULT_KEY and written to a new file on the data
disk. Then archie restarts on the same image, with the file's sha256 and a number of this one restart in its start command.
The values typed at first stay in the environment; archie uses the file's value in place of the old one, or does not start.
The record keeps the sha256, never a value, and every later release carries it. Older files stay on the disk; nothing deletes
them.

- **It checks that archie starts, not that the value is right.** A well-formed but wrong Slack token or signing secret can
  pass. Try archie in chat afterwards, and run `secret` again if it does not answer.
- SECRET_RETURNED: no start used the new file in time, and archie runs as before. Run it again with the right value.
- SECRET_UNCLEAR: Archil did not answer, and the service does not show the change. It may still arrive, so nothing else is
  sent, not even a way back. Run the same step again: it goes on at once if the change has arrived. If it has not, every secret
  step and updates stay refused, however long it takes. Ask Archil whether the request can still be carried out.
- `clear-pending`, 15 minutes later at the earliest, gives such a change up. NOTHING PROVES THAT IT WON'T STILL ARRIVE, and it
  would replace newer values: that is the decision its plan asks for. If it does arrive, `status` says
  `runsRecorded: false` (look at it now and then after giving one up) and secret steps refuse with PENDING_OPERATION; the next release puts the recorded file back, but not values from a full form that came late: type that form again.
- READY_TIMEOUT: archie did not become healthy, with the new file nor the one before. `secret` needs a running archie; if
  it stays down, use `secrets-file-off` or the full form. Updates are refused until one of the three has finished.
- After a step that stopped, `secret` first settles which file archie uses and adds the new value to that one. If the
  earlier value was given up, type it again.
- Nobody else may change the service, here or in Archil's console, while one of these steps runs: Archil can't refuse the later write.
- SECRETS_FILE: the running start is from before this feature, or the file in use is gone from the disk or was changed.
  If it is the file, use the full `secrets` form.
- SECRETS_LABEL: the image is from before this feature and would run on the old values. Choose a newer one, or first use
  the full `secrets` form.
- The full `secrets` form sends everything again and leaves the file; it is finished when the start of that very form says that
  it runs. Type today's values in it, the changed ones too.
- `secrets-file-off` leaves the file without typing anything: archie GOES BACK to the values typed at the last full form.
- After a `restore` to a new disk, or with a new ARCHIE_VAULT_KEY, use the full form: the file does not carry over.

## The daily release

One command does everything up to the go. It changes nothing on live: the only thing it sends is the new release branch.

```bash
node --use-system-ca deploy/daily-release.js prepare SETTINGS RECORD FOLDER [--set NAME=VALUE]
```

SETTINGS are the private settings of the last release, RECORD the live record, and FOLDER a new private folder for this
release, both outside any checkout. Run it from a checkout of main with its packages installed. It takes as long as CI
does; if it stops, run the same command again and it goes on with the same release. `--set` changes a release setting and
raises the file's revision. The first release with the everyday look-ups needs `--set ARCHIE_CONTACT=` (nothing after the =) to leave that
setting off, or a contact after it, because the settings of older releases don't name it. The first release with links that wake a bot needs `--set ARCHIE_HOOKS=off` (or `on`) for the same reason, and the first with bots that wake on mail, reviews and meetings `--set ARCHIE_EVENTS=off` (or `on`). If SETTINGS repeat that setting with the live value (the sandbox image ids, for instance), the
new `settings.json` gets the new value too; your own file is not changed. Any other difference, also
for a setting that live does not have yet, still stops with `RELEASE_SETTINGS_MISMATCH`: change SETTINGS yourself.

It makes the release branch from main with the live release settings, waits until `test`, `e2e`, `image` and `publish`
have passed on that commit, takes the image's digest from the registry, and writes `settings.json` with only the image
and such repeated settings changed (it holds keys: keep the folder private). Then it reads live: that the recorded image
runs and is healthy, which
migrations are pending, and the fingerprint of the update. It refuses when a failed update could leave archie down, and
when a start that was cut off left a backup aside, which the next start could delete.

The update deletes the backups that releases made more than 7 days ago, without sign-offs
([Old backups go by themselves](#old-backups-go-by-themselves)). `prepare` lists the backups that releases made, on the data disk and their copies on the backups disk, and names
the ones older than 7 days: that is how long we tell people who delete their account that backups stay. It never names the
newest whole one on a disk, nor the live release's folder on the data disk; its copy on the backups disk goes by age like the
others. A folder counts as old once its newest dump is. The names are no list to delete by: a newer copy can be one that
`restore` refuses (`BACKUP_UNVERIFIED`), and the list can't tell. What the update leaves needs a clean-up of its own, with two
sign-offs from members other than the runner: make sure that the newest copy that `restore` takes stays. `prepare` only
lists: it opens and deletes nothing. Archil's disks have no size limit on
a paid plan, so free space is not what to watch.

It also tries the bots of the release (`deploy/bot-check.js`, about a minute, some 36 short runs on the Claude plan): throwaway bots with
made-up jobs, through the launcher real bots use, with an outside tool that sends nothing and whose Allow, No or silence is made up. All of it runs in a closed-off space (bubblewrap) that has the
release's checkout and a loan of the Claude login that can't renew it, but not your other files, and it ends after a few minutes at most. The question gets one line: how many
of the checks on keeping instructions, remembering and asking first went well, and which failed. A failure doesn't stop the
release: it is there for Luca to weigh. What each bot said is in `bots.json` in FOLDER. The machine needs `claude` signed in, `bubblewrap` and `socat`;
without them the line says "not checked" and why, and running `prepare` again tries once more. By itself:
`node deploy/bot-check-space.js FILE`. On a Debian or Ubuntu machine without root, `sh deploy/bot-check-tools.sh DIR` puts the two programs in
`DIR/bin` (DIR: a new folder outside every checkout); start `prepare` with `PATH=DIR/bin:$PATH`.

1. Read `go-question.md`. Add what the command cannot know: what is off until somebody switches it on, and what was never
   tried on live. Send it to Luca with `spindle need --file`.
2. If no migration is pending, archie takes no backup at its start: take the daily database backup yourself.
3. After the go, run what is in `after-the-go.txt`, once and as a whole. `ready` reads everything again right before the
   update and stops if live or the plan is not what the go was for.
4. If only the update's last step fails and it says that the release is live, run `copy-backups`; don't go back to the
   old image. Then do step 7 of the release check below.

The release's checkout is next to yours, named after the branch. Remove it with `git worktree remove` once a later
release is live.

## The release check

Before any release, in this order:

1. **Main is green.** CI on the commit passed, including the service image build. Read the image digest from the build.
2. **Build the plan offline.** Run `plan` with the settings for that digest. Read the fingerprint, the action, the image
   and what it says will change.
3. **Re-make the plan on the day.** Every update changes the record, so a plan made earlier is stale. Make it again and
   sign the new fingerprint.
4. **Two members other than the runner confirm** the plan is safe, by fingerprint.
5. **Check the channel and the last result** (day log, previous diagnose) so you don't run on top of something else.
6. **Run it once** with `--confirm`. If it stops, don't rerun it blind: read the status first.
7. **Check afterwards.** `status` gives the recorded image, the live app status and its address; it does not show which
   image is serving. After an interrupted update the record can name the old image while the new one is serving. So use
   `status` to find the app's origin, then check that its HTTPS `/healthz` returns `ok: true` and the
   `x-archie-release` header of the image you intended (`diagnose` gives the expected release for a recorded image).
   Then check the day log shows a clean start.
8. **Hand it to the owner to try.** Don't release the next feature until they say it's good.

How an update protects data, and what it does not:

- The update needs a backup key and a backward-compatible migration policy. The service's start makes a **pre-migration
  backup** of an existing database, using the `pg_dump` bundled in the new service image, **before** it applies pending
  migrations. That happens after the controller has already switched the image.
- Every start with migrations pending takes a new pre-migration backup, also when the same release is tried again. If an
  earlier try applied some of the migrations, its backup from before the first one stays in `backups/pre-<release>/` and
  the newest retry's goes in `retry/` inside it.
- Archil's Postgres accepts only direct TLS, so every database tool (`pg_dump`, `psql`, `pg_restore`) is started with
  direct TLS for a database on another machine. An operator's own `pg_dump` or `psql` must be version 17 or newer: an
  older one cannot do direct TLS and fails to connect. It never falls back to plain text.
- That pre-migration copy lives on the data disk. `restore` does not read it there: it reads the sealed copy that
  `update` puts on the backups disk ([Backups off the data disk](#backups-off-the-data-disk)).
- If the new start fails, the controller **tries** to put the old image and command back. That attempt, or its health
  check, can fail too. **Check the serving revision and health before you say it recovered.**
- Putting the old image back does **not** reverse database migrations. `restore` does not undo them on the running
  database either: it restores a completed backup into a **separate recorded disk and database**, leaves the active
  database alone, and does not switch the app to it.

### Backups off the data disk

Once an update is accepted and recorded, it copies the backup that the new image's start took (the main one and the one in
`retry/`) from the data disk to the backups disk, sealed with the backup key. It then reads the copy back, opens it and compares it with the
original. Both files are sealed on the operator's computer, whatever is in them. The answer lists `copied`, `alreadyThere` and `notCopied`, with the name `restore` takes. A release with no
migrations pending takes no backup, so it lists none.

- **Anything in `notCopied`** (exit code 1; the reason is given, `BACKUP_COPY` or `BACKUP_WRITE` for instance): the release is live and recorded, but this backup has no good copy. Run `copy-backups`. An entry with `takenAt` and no
  folder is a backup that the update recorded and that is no longer on the data disk either: say so, it is lost. It stays in the record, so
  `copy-backups` goes on listing it and exits with 1; there is no command to dismiss it.
- **Exit code 1 from `update` is therefore not always a failed rollout.** When the answer with these three lists was printed, the
  release was accepted and only its copy is incomplete: don't roll back or run the update again. A failed rollout prints a reason and no lists. If in
  doubt, compare the recorded image with the serving revision.
- **`restorable`**: archie's programs can write the data disk, and restoring runs what a dump says. So the launcher
  tells the operator the digests of the backup its own start took, `update` records them, and only a copy with those very bytes is one that
  `restore` takes. A copy with `restorable: false` (from before this, from an update that failed, from a start whose word was not heard, or with a vault file that was not all sealed) is kept, sealed, but
  `restore` refuses it with `BACKUP_UNVERIFIED` before it makes anything. Getting data out of one needs an isolated place that holds no keys; there is no command for it.
- `copy-backups` does the same for every image in the record: use it after an update that failed, and once for the
  backups from before updates copied them. It can be run again at any time: a copy that is there is checked, not written again.
- Copying deletes nothing and writes nothing on the data disk. A copy that is there under the same name but is not the same is reported and left as it is.

### Old backups go by themselves

Luca's rule of Dec 24: archie may delete the backups that releases made once they are older than 7 days, without two
sign-offs, and always keeps the newest one. It is the last step of an `update`, after the release is recorded and its own
backup has its copy. If anything is in `notCopied`, it deletes nothing.

- It first opens the copies on the backups disk, newest first, until it finds one that a release made and that `restore`
  takes. That one stays, and only what is older than it is deleted, on either disk. If there is none, nothing is deleted.
- A folder on the data disk goes only if each backup in it has a sealed copy that is older than 7 days too. Its copy goes after it.
- These stay: the live release's folder and the newest whole one on the data disk, a backup that an update recorded and that
  was never seen copied, any folder without a copy (`copy-backups` makes one for the recorded images), what a cut-off start
  left in `.pending-*`, and a copy that does not prove, under the backup key, that a release made it. What `prepare` goes on naming
  needs a clean-up with two sign-offs.
- A folder is moved to a `.pending-*` name right before it is deleted, and put back if it is not the one that was listed.
- The answer lists `deleted`, by disk, and `notDeleted`, with the reason (`BACKUP_EXPIRE`). The release stays either way and
  the exit code stays 0. The next update tries again, and the next `prepare` names what is still there.
- Without an update nothing is deleted, so a backup can get older than 7 days when no release comes.
- The operator's computer holds each dump in memory while it copies it, up to 32 MiB for the sealed file (the dump itself a few bytes less); a larger one is listed in `notCopied`.
- A backup in the older format (made by the operator itself, before images backed themselves up) with a vault file restores only where the settings hold ARCHIE_VAULT_KEY.
- The vault file's own entries stay sealed with the vault key inside the copy. The Discord keys file (`discord-keys.json`) is not in any backup.
- `deploy/test/backup-copy.test.js` proves on every CI run that such a copy restores: it backs up a made-up database, copies it,
  restores the copy into an empty one, compares every row and applies the waiting migrations. A restore of a copy of the live data has
  **not** been practised by this; that is a `restore` with its own sign-offs.

Release branches (`release/<name>`, one level only: `release/a/b` runs no CI and publishes nothing) are cut only from a live commit plus merged PRs, by cherry-pick. They run the same CI as main and publish the same tested image; nothing else is added to them. A push runs the workflow files of the pushed commit, not of main, so every release branch must carry the current workflow files (cherry-pick the commit that last changed them).

## Rule-5 probe runs (security runs)

The isolation probe checks that the separate-users setup works on Archil before own Discord apps are released. The probe
process uses only dummy files in a folder next to the vault file on the data disk. But `create` itself provisions real
(rehearsal) resources: disks, a database, an image and a service. So a probe run is a full test create.

How to run it:

1. Start from **fresh full-test settings**: a rehearsal namespace nobody has used, a **new record file**, the approved
   rehearsal operator key, and a separate **inert dummy runtime value and dummy backup key**. It refuses live mode and
   health-only mode. Keep the keeper off.
2. Build the settings from a commit at or after the probe's merge, set `ARCHIE_PROBE=isolation` (or `ARCHIE_PROBE=slack-coloc` for the Slack per-bot co-location probe; exactly those values), and change nothing else
   that affects the start.
3. Make the plan, get the lead's OK on the fingerprint, then create.
4. **A nonzero exit after about 12 minutes is expected only if the app really reached the probe**: the probe never
   answers the health check, so the ready check times out. A failure for any other reason (a refused plan, a failed
   provision) is just a failed run. The record is then not `configured`, so `update` on it is refused; use a fresh create
   for the next run.
5. **Count a run only when the terminal probe line is in the recorded image's logs.** Read it with `diagnose` (next
   section): one line per check, `probe: PASS <check>` or `probe: FAIL <check>`, then `probe: ALL PASS` or
   `probe: FAILED`. No terminal line, no result.
6. **Retain only.** The SDK cannot stop a service, only update or delete it. The probe services stay running until a
   later clean-up, which has its own approval by two members other than the runner.
7. If any check fails, own Discord apps stay off and their release is held. A failed group check also prints the error
   codes and a control run on a local disk, so you can tell the data disk from the code.

Record the lines (check names and PASS or FAIL only) in the run's result note.

## Where the logs and diagnose output are

- The service writes **day logs on its data disk**: `logs/YYYY-MM-DD.log`, kept for a week. The release opens them before
  the pre-migration backup, so a start that stops early still says why.
- **`diagnose SETTINGS RECORD IMAGE_ID`** reads the recorded state and logs, read-only. It prints JSON with the image,
  release, any failure marker and log lines: **up to 200 scrubbed lines per day**, for the day the recorded image was
  created and the day after, when they exist. The scrubber is pattern-based, so it can miss things.
- **Save raw diagnose output only in a private file outside the checkout** and share checked excerpts, never the whole
  output, and not in a PR. A whole-account inventory stays private.
- `start: stopped before serving (preparing the disk or giving up root: WORD)` names why the disk step refused: `NOT_ROOT`, `NO_VAULT_FILE`,
  `DISCORD_FILE_ELSEWHERE`, `BACKUP_DIR`, `DISK_LINK`, `RUNTIME_FOLDER`, `RUNTIME_FOLDER_LINK`,
  `RUNTIME_FOLDER_OWNER`, `RUNTIME_FOLDER_OPEN`, `ROOT_KEPT`, `CAPABILITIES_KEPT`,
  `USER_NOT_CHANGED`, or a system code such as `EACCES`. `ERROR` is anything without a word.
- The console cannot be read from the CLI. If a program writes only to the console, diagnose won't see it; the program
  has to write to the day log.
- `status` shows what the record says exists, and reads the recorded app to report its live status and address.
  `runsRecorded: false`: the service does not have the image or start command of the record. Find out why before anything else.
  It compares what the service is set to run: `true` does not say that this has started or is healthy. It is left out while a
  create, update or first login switch is unfinished; while a change of a secret or the Discord key is open, either side counts.

## Clean-up, by recorded ids only

Clean-up accepts only a **test rehearsal** and needs an unambiguous test record.

**What it deletes, and what it keeps.** It deletes **recorded services only**: the keeper first, then the app. It checks
for unrecorded services on the disks we own and refuses if it finds any. It **retains every disk, database and image.**
The preview lists recorded resources, so **not every item the preview lists is deleted**; read the delete set, not the
whole list.

1. Work from the **record files**, not from a search of the account. Every ID comes from the record made at creation.
2. Put the oldest and abandoned rehearsals first, and say which are still running on purpose.
3. Preview: `node --use-system-ca deploy/archil-cleanup.js plan SETTINGS RECORD`. The preview lists records, not a labeled
   delete set. Find the recorded **keeper and app** rows: those are the only service slots apply can remove.
4. Get two members other than the runner to confirm the fingerprint.
5. Apply once: `node --use-system-ca deploy/archil-cleanup.js apply SETTINGS RECORD --confirm FINGERPRINT`.
6. **Read back and record the retained IDs** (disks, database, images), and what was deleted, by ID.

Never delete a disk, service, sandbox or image because it "looks like ours". If it isn't in a record, leave it.
Clean-up is not part of a security run.

## A stuck account deletion (gateway copy record)

*Applies to releases with the gateway copy change (PR 121), including release 2. Older ones have no `gateway_copy_ack` table.*

**When:** an account deletion keeps retrying with "The gateway copy of the tokens has not been cleared yet", and the row
that holds the person belongs to a run that has not cleared it. A running web program clears its own holds within
seconds. A row that stays is from a run that did not stop cleanly (a launcher crash) or from a second run that is still
alive. Decide which before anything else.

**An old heartbeat, a restart of the service, or a missing folder is NOT proof that the run is gone.** Don't retire a
row on any of those.

This is a manual database change on the live app, on purpose: nothing in the code can tell that another run's copy and
key are gone, so nothing clears these rows automatically. A launcher crash therefore holds account deletions until an
operator does this.

1. **Find the rows**, in the app database:
   `SELECT runtime, host, dir, beat_at, cardinality(holds) AS people FROM gateway_copy_ack ORDER BY beat_at;`
2. **Get proof for the exact run** you want to retire (its `runtime` id), each from the place that runs it:
   - a. its launcher process has exited;
   - b. its web process has exited;
   - c. its gateway process has exited;
   - d. its projection is gone: the file called `current` (and any `.next`) in its folder (`dir`, on the machine in `host`)
     is removed. Remove it yourself if it is still there, then look again.

   The run's own record of what it started (launcher log lines, the service's process list on that machine) is the
   evidence. **If you can't show all four for that exact runtime, leave the hold in place.** Waiting is the safe choice:
   an account deletion that waits loses nothing, while a hold removed too early lets a deleted person's token stay readable.
3. **Only then delete exactly that row:** `DELETE FROM gateway_copy_ack WHERE runtime = '<runtime id>';`
   One row, never the current run's row.
4. The waiting deletion finishes at its next retry.

Don't count on the program to protect you if you remove a live run's row. It does remove its own copy and stops writing,
but the window before it notices is not safe, and this runbook makes no promise about it.

## When something goes wrong

- Stop. Don't retry the same action blind.
- Read `status`, then `diagnose`, and keep the raw output in a private file as described above, not in shared notes.
- Report the exact message to the lead and the builder. Never fake a result.
- A rehearsal that is "stuck" is not a reason to touch a resource that isn't in the record.

## Release settings (deploy/live-settings.json)

Plain settings no longer need a secrets form. Each release branch adds `deploy/live-settings.json` (`{ "version": 1, "revision": N, "env": { ... } }`; `deploy/live-settings.example.json` shows the shape; main ships no real file). It must name every plain setting the loader knows: SLACK_APP_ID, SLACK_TEAM_ID, SLACK_CLIENT_ID, DISCORD_APP_ID and DISCORD_PUBLIC_KEY (both empty means Discord off), the two sandbox image ids (gate-passed, both the same), ARCHIE_DB_POOL_MAX, ARCHIE_OWN_APPS (`on` or `off`: whether bots may use their own Discord apps; `on` is refused unless ARCHIE_SEPARATE_USERS is `on` and Discord is on; saved tokens stay sealed while it is off, and deleting an account still removes them), ARCHIE_SEPARATE_USERS (`on` or `off`), ARCHIE_RELAY (`off`, `clean` or `on`: with it on, every call a bot makes to a connected tool, other than the everyday look-ups, waits for its owner's OK, only Linear can be used, and bots get no tool keys; `clean` comes in between, see the next section; both are refused with a sandbox image from before the relay), ARCHIE_CONTACT (a public page or a role mailbox where you can be reached, never with a login, key, ? or # in it, because the release's image can be read by anyone; it is sent to MET Norway and Wikimedia, whose rules ask for one, and to nobody else. Empty means no contact is sent, and weather, Wikipedia and films aren't offered. It isn't kept secret: anyone who can pull the image can read it, so use one you don't mind being public. A person in charge should have read MET Norway's terms, api.met.no/doc/TermsOfService, before it is set), ARCHIE_HOOKS (`on` or `off`: whether an owner can make a private link that lets another service wake a bot; it opens `POST /hook/…` on the web address to anyone who has such a link. `on` is refused unless ARCHIE_RELAY is `on`, because only then can such a run be kept from the owner's connected tools. Off again, every link answers 404 at once and keeps its place until it is on again or deleted), ARCHIE_EVENTS (`on` or `off`: whether a bot can wake on new mail, a review somebody asks for, or a meeting. The worker then looks for those every 5 minutes with the owner's own sign-in, in the tools the owner allowed it for on a card, and nothing else. `on` is refused unless ARCHIE_RELAY is `on`. Off again, nothing is looked for and what was set stays until it is on again or cancelled), ARCHIE_SIGN_IN (`on` or `off`: with it on, the owner of this archie can sign in on the web page with Slack or Discord without a link and stays signed in for 30 days; it counts only once the list of people is in the database, and `off` ends those sign-ins for good; the first release that knows this setting is refused without it, so give `prepare` `--set ARCHIE_SIGN_IN=off` to keep it off), ARCHIE_PAGE_CHAT (`on` or `off`: with it on, the owner of this archie can chat with their bots on its web page; it counts only once the list of people is in the database, and nobody else can chat there; here too the first release that knows this setting is refused without it, so give `prepare` `--set ARCHIE_PAGE_CHAT=off` to keep it off) and ARCHIE_MACHINE_MB (the size in MiB of the machine the service has to itself, `8192` for 8 GiB, which lets people upload bot pictures on a service with no cgroup memory limit to read, as live is today; empty turns that off, and a service with a readable limit takes pictures either way. Name a size only for a service known to have a machine of its own with no lower memory limit set from outside, and after the picture rehearsal). Images can be pulled by anyone, so it holds no people ids and no secret: the people lists and secrets stay in the environment.

**From `off` to `on`: a release with `clean` first.** Until the relay is on, a connected tool's key sits in the network rules of its owner's sandbox, and a paused sandbox keeps them. Never go from `off` straight to `on`.

1. Release with `ARCHIE_RELAY` `clean`. This takes something out of every person's sandbox, so it needs the two sign-offs for a clean-up, and first a passed gate run that tried the clean-up on real Archil (`gate.txt`, "the clean-up before the relay"). While it is set nobody's bots have tools; everything else works. The worker goes over every person with a sandbox, one at a time and never during a run: it cold-starts the sandbox (also a paused one), takes the tools' keys, rules, mounts and programs out, checks that they are gone, and stops it. Whoever uses a sandbox before the worker gets to it has the same done first, and waits a little longer for that answer; if it can't be shown to be gone, that person's bots don't answer. No disk, sandbox or saved key is deleted, and the next message starts the sandbox again.
2. Read `diagnose`. `old tool access` gives counts only: `cleared`, `left` (tried again by itself, after at most half an hour), `unproven`, `unanswered` (requests for a new sandbox in the last hour that Archil never clearly answered; looked at again by itself) and `unrecorded` (sandboxes at Archil with archie's labels that aren't on record). Go on only after `old tool access: archie's rules, mounts and programs are gone from every sandbox`. `NOT shown to be gone everywhere`: stop and tell the builder. `unproven` is not tried again until the service restarts. `unrecorded` ones are never touched and may still hold a key: find out what they are first; the clean-up looks again by itself.
   What this shows is about archie's sandboxes only. A key that a tool gave back and a bot wrote to its disk or into a chat stays good until its provider ends it. To be sure of those too, end the old keys at each tool's provider and connect the tools anew.
3. Release with `on`. Going back to `off` puts the keys back into the sandboxes, so after that begin at 1 again.

A live start refuses, naming only a code or the setting's name and never a value, when the file is missing, does not parse, lacks a name, has an unknown name or a bad value, or when ARCHIE_PROBE is set. The environment's old copy of any of these names is dropped, so deleting a line cannot bring an old value back; to revoke, write the off value. Rehearsals (test mode) carry ARCHIE_SETTINGS=env, which is refused for live, and use their own environment. An image-only update of a rehearsal keeps the values it was created with (ARCHIE_OWN_APPS among them): changing its private settings afterwards does not change them, so create a new rehearsal to try another value.

The revision goes up with each release that changes the file. The operator reads the checkout's file for the plan, the secret prompts and the preview (the plan shows its hash and revision, and a private plain setting that differs from the file is refused before any write), refuses an update whose revision is lower than the one the record accepted (an equal revision must carry the very same file, by hash), and records the revision and hash only after the update succeeds. The started image writes the hash of the file it read into its pre-migration marker, and the update rolls back with SETTINGS_MISMATCH if that is not the plan's hash: this is evidence read after the start, not before the first write. ARCHIE_SEPARATE_USERS is a protection: a file can turn it on, never off over a service that has it on.

Going back to a sandbox image in `IMAGES_WITHOUT_CHANNELS` (`packages/provision/src/image.js`) stops bots from answering their owners in channels: they ask for a direct message instead. Answers to other people and direct messages go on. That takes a service image with this check (from PR #260 on). If the service goes back to one from before it too, bots answer in channels again and can read the logs of direct messages there, so don't combine the two.

Two ways back matter for a bot whose owner turned **Searches the web** off. Other bots go on in both:

- **An older sandbox image** (`IMAGES_WITHOUT_NO_WEB`, same file) with the current service: that bot doesn't answer its owner or run its schedules, because the image can't keep it from searching. It still answers other people, without the search. Its page still shows the choice, so its owner can pick Yes to have it answer again; nobody can pick No until a newer image is approved.
- **An older service release**, from before migration 0078, with the migration still in place: the database refuses every start of that bot, for its owner and for others, until the newer release is back. That page doesn't have the choice. Undoing 0078 is refused while there is such a bot.

Rollback floor: a live plan refuses every host image from before the loader (`PRE_LOADER_HOST_IMAGES` in `deploy/archil-plan.js`), because such an image reads the environment alone and could bring back a revoked setting. An older image is reachable only through a reviewed change to that list. Once a release with the loader is recorded, an update is also refused if the image it would roll back to is on that list (the first loader release may still roll back to today's image: nothing has been revoked yet).

**A test service made before the rehearsal marker** has no `ARCHIE_SETTINGS=env`. An image-only update is refused before any write (RELEASE_SETTINGS): recreate such a service with the current code first.

**A rehearsal shaped like live (separate users off).** By default `create` makes a service with separate users on. The live service was made before that setting existed, and its first images ran as root and left root's files on the data disk. This setting alone does not decide which user a newer image runs as, so to rehearse live's disk, create on the old image live runs and then update. For that, put `"separateUsers": "off"` in a test rehearsal's private settings before its first `create`. The service then never gets ARCHIE_SEPARATE_USERS, as on live. The plan shows the choice, its fingerprint binds it, and the record keeps it: a record made one way is refused with settings that say the other. Live settings refuse the field, and so does any value but `off`. An update sends no environment, so the choice stays. A new disk has no `keys.json`: archie writes it the first time a signed-in person's own API key or tool sign-in is saved, not when it starts.

**The secrets form and separate users.** The form leaves separate users to the release file: with `off` there it does not send the name, with `on` it sends `on`.

**A database login for each program, and what a failed update goes back to.** The image label `org.archie.database-logins=program-attempt` says that the image gives each program its own database login and marks it with the attempt it was started for (images from before that mark say `program` and are refused). With a release file, `create` and `update` read it the same way as the label below and refuse an image without it (LOGINS_MISSING) before any write. `update` reads this label without a release file too, before it imports the image (which must then be readable on ghcr.io without signing in). In every mode the start's marker must say so too, or the update goes back. An update's plan has a `fallback` line with the exact recorded image a failed update starts again and which database login its programs get. Only the first release with these logins may go back to an image whose programs get the admin login: the plan says so in capitals, and it is refused (LOGIN_FLOOR) if the release file has separate users on. Once a release with them is recorded, every later update goes back to a recorded image that has them, or is refused.

**The gateway reads named tables and columns only, and no older image comes back.** The label `org.archie.gateway-reads=named-columns` says that the image migrates the database to where the gateway's login reads only what is listed for it (migration 0028), and that its gateway needs no more. `create` with a release file and every `update` refuse an image without it (READS_MISSING) before any write. When an update is accepted, the same write that records the image records it as the floor (`namedReads`). Until that write, a failed first release still goes back to the image before it, which gives its gateway the wide reads again when it starts. After it, a failed update only goes back to an image recorded this way, and an update whose record names any other is refused (READS_FLOOR) before any write. A newer release file does not change that.

**Until the Discord key's own step, a live update is accepted only without that key.** `ARCHIE_DISCORD_KEY` opens the users' own Discord apps, so it goes in by a step of its own after an update is accepted without it. Archil's reads do not return a service's environment, so `update` with a release file adds `no-discord-key:<launch id>` to the image's start command, with an id made for that update. A start with it that finds the key, even an empty one, stops before the backup, the migrations and every program, and writes one line with its id to the day log. `update` reads that line, stops at once and says DISCORD_KEY_PRESENT. A start without the key says so itself at `/healthz`, with its id, from its first moment on and long before it is healthy (503 until then). An image is accepted only when the answer that shows it healthy names this launch and says that the key is absent; nothing on the data disk decides that. The accepted image keeps the command, so a restart checks again, and a key added by hand in the Archil console stops archie. An image from before this does not know the command and never becomes healthy. `update` also refuses before any write (DISCORD_KEYS_FILE) when the data disk already has a `discord-keys.json`. Once the key's step was started, none of this applies: the key is then expected. `create` does not check: a new service gets its environment from the plan, which never has the key.

**A failed update may leave archie down, on purpose.** An image from before this check would take a Discord key that is in the environment, so it is not started again until the update's own launch has said that there is none. That is written in the sealed record (`keyAbsence: unknown`) before the new image is sent, so a crash, a timeout or a lost answer changes nothing. Only that launch's own answer on the service's address counts, never the day log, where the programs' output goes too. If the launch said that the key is absent, a failed update goes back as always. If not, nothing is started and no login is ended by the update itself: archie stays down, or runs the new image without it being accepted, and the reason is DISCORD_KEY_PRESENT or DISCORD_KEY_UNKNOWN. Then:

- DISCORD_KEY_UNKNOWN: plan and run `update` again. It asks again, and goes back, or on, only if the answer is there. If the app still runs the old image (Archil refused the switch), `clear-pending`, with its own sign-off, ends the update. If that was a first switch, it also stops a late start of that attempt and ends that attempt's logins, and no others; it starts no image. The old image stays on hold: `secrets` is refused until an update was accepted or went back with the key proven absent.
- DISCORD_KEY_PRESENT, or still unknown: the action `discord-key-remove`, with its own plan and sign-off. All secrets are typed again, without the Discord key, and the whole environment is sent with the stopped update's own image, as a new launch that refuses the key. The old image is never started by it. It succeeds only when that launch says that the key is absent; then run `update` again. If it says DISCORD_KEY_PRESENT, Archil kept the old value and the key has to be taken out at Archil; archie stays down until then.
- The update from release 1 to release 2's image `ec8ab947…`, and only that one: the action `release-1-return`, with its own plan and sign-off. It is for a start that stops at its disk step about once a second, too soon to answer at `/healthz`, as release 2's first image did on Dec 23, and only for the refusals that release 1 doesn't have (`stops` in `archil-plan.js`). Any other stop there (`ERROR`, `EMLINK`, a disk error) is refused: find its cause first. Give the time of the update's write exactly as the update's own watcher printed it, to the last digit, after the action: `plan <settings> <record> release-1-return <time>`, then `release-1-return <settings> <record> <time> --confirm <fingerprint>`. Wait until that has gone on for two minutes. Its plan can be made only after the update has stopped, as it names that launch. Run it from the stopped release's checkout with this version of the action, and with that update's settings. It sends release 1's image and command only and asks for no secret. Its plan names the evidence that the approvers accept in place of the launch's own answer, and it checks that evidence again first (RETURN_EVIDENCE when it is not there, and then nothing is sent). If release 1 is not healthy in time (READY_TIMEOUT), the update stays recorded as stopped; plan the same action again: once Archil has release 1, it sends nothing more and only waits for its health. It reads the service again right before it sends, and refuses if its image or command is not that launch's, or if the time of its last write is not the signed one. Archil's update takes no condition, and a change of the environment alone may not show in that time. It holds the database's migration lock from before it reads the evidence until 95 seconds after it has sent the update, so no start of the stopped image can migrate meanwhile; keep it running until it ends. DB_CONNECT before that means that nothing was sent. RETURN_MIGRATED means that release 1 is healthy and recorded, but the stopped image migrated the database all the same (that connection was lost, or Archil kept the replaced instance longer): release 1 then can't end accounts until a newer release is live, so tell the approvers at once. RETURN_UNFENCED means that release 1 is healthy and recorded and the database was still as before, but the lock is not known to have held to the end: read the migrations again after a few minutes, before anyone calls it a clean return. Only a run that reached release 1's health and read the database can say so: UPDATE_APP means that Archil's answer was unclear and nothing was checked, so read the service and run the same action again. So from the plan until the action has finished nobody else writes to the service, also not in Archil's console, and the approvers confirm that nobody has since the secrets form of Dec 21. Do not use `discord-key-remove` for this update: it turns separate users on in the service's environment, and release 1 then refuses to start.

Once an image was accepted this way it refuses the key itself, so a later failed update goes back to it at once.

**The list of people's own step.** It needs an image with the label `org.archie.people-list`. An `update` never switches the list on; with `peopleOwner` in the private settings its plan says STAYS OFF. After an image that knows the list was accepted, the action `people`, with its own plan and sign-off, starts that same image again so that it goes by the list in the database instead of the environment. Only `peopleOwner` can change the list, through the release's own app. **At first only the owner is let in.** Nobody is copied from the environment: the owner, who must have connected to archie once, adds each person with `/archie allow`, then confirms the whole list with `/archie people`, and until that last step nobody else can use archie. That includes the owner's own second chat account. The first start with the list, and each one with a new restore id, also signs everybody out of the page. The action succeeds only when the new start itself says that it goes by this very list.

- Before its sign-off, the approvers confirm that no full `secrets` form ended without Archil's answer. Such a form is not recorded as open when no secrets file was ever used; if it still arrived afterwards, archie would stop, or an image from before the list would come back and let people in by the environment. If one did, HOLD the switch until Archil says that the request can't be carried out any more.
- There is no way back. The sealed record says so (`peopleList`) before the start is sent, and keeps it if the start fails or its answer is lost. From then on every start carries the owner and a restore id in its command, taken from the record, and the guard sends no other. An image that does not know the list refuses such a command.
- PEOPLE_UNCLEAR: Archil did not answer, and the service does not show the start. It may still arrive and would then undo anything sent after it, so nothing else is sent: updates and every secret step are refused (PENDING_OPERATION). Run `people` again: it sends nothing, and goes on once the start has arrived. `clear-pending`, 15 minutes later at the earliest, gives it up; NOTHING PROVES THAT IT WON'T STILL ARRIVE. The list stays recorded, and `people` then sends a new start.
- READY_TIMEOUT: the start arrived but did not become healthy, so archie may be down. Run `people` again, which only waits for its health, or `update` to another image that knows the list.
- The owner, workspace and app stay as they were first recorded. `people` and `update` both refuse others (PEOPLE_OWNER), and so does the start itself: a start sent for an earlier owner could otherwise arrive late and give the list back. So check the owner in the plan with care before the sign-off. Only a backup restored into a new disk and database can begin with another owner; handing the list over in place is not built.
- The restore id is made from the ids of the recorded disk and database, so a backup restored into new ones brings a list that is held until the owner confirms it. A database that Archil itself turns back in place keeps its id: that is not seen.

**The Discord key's own step.** The ordinary `secrets` action does not ask for `ARCHIE_DISCORD_KEY`. It goes in with the action `discord-key`, with its own plan and sign-off, at the same prompts or `--form PORT`. Every secret is typed again, because one update resends the whole environment. It is refused (DISCORD_KEY_EARLY) unless the release has separate users and own apps on, the running image was accepted by an `update` without the key, that image is recorded as reading the gateway's tables by name, and an isolation pass is recorded for it. From the step's start every `secrets` update asks for the key too.

1. `isolation-check` records the pass. It changes nothing on Archil or in the database and needs no plan. It asks the running service itself, without a cache, whether its launcher found the three programs apart and without the key; it checks in the database that the logins that can sign in are that start's three and can do exactly what their layout says, and that nothing of an own Discord app is stored; then it asks the service again. The pass names the service, image, settings, start and database.
2. `plan discord-key` shows the pass, and it is part of the fingerprint. **Both approvers review it.** Any restart of the service ends it: then run `isolation-check` and plan again.
3. `discord-key`, with the fingerprint. After the form is filled it looks again, and refuses (ISOLATION_PASS) if anything differs, the start included. Then the step is recorded as started, everything the update needs is read, and it looks once more. Only if it is still the same start are the secrets sent. If that last look refuses, nothing was sent, but the step stays recorded as started.
4. It is recorded as set only when a new start says that web and worker have the key and the gateway does not, and the database shows that start's own logins with exactly their rights. Otherwise it ends with DISCORD_KEY_UNCONFIRMED and stays started.

**What the last look cannot see.** Archil's update takes no condition on the running start. If the service restarts after the last answer and before Archil handles the update, a start that nobody signed for is replaced by the one with the key. The start that receives the key is always a new one in any case. It is the same recorded image, and it checks its own three programs again before any of them uses the key; the operator then checks that start from both sides before it records the step as set.

"Started" does not say that a key ever arrived. Until it is set, a key is sent only to a start that proves that it already has one, or, by `discord-key` alone, to the start in the signed pass. So after a crash or an ISOLATION_PASS, while the running start has no key: `isolation-check`, then `plan discord-key` and both approvals again. `secrets` is refused meanwhile. A service that does not answer gets no key; go forward with a newer release.

From the moment it is recorded as started there is no way back: after a failure, a restart or a lost answer, run it again with the same key, or go forward with a newer release. We do not know whether Archil starts the service again for an update that changes nothing; if it does not, sending the same secrets again also ends with DISCORD_KEY_UNCONFIRMED, and the way on is a newer release and then this step on it.

- ISOLATION_PASS: nothing was sent. With a program and a word after it (`gateway column`), that program's login can do something in the database that its layout does not give it, or not all that it does. Find out who changed it; do not go on.
- OWN_APP_ROWS (from `update` too, before it changes anything): the database already holds an own Discord app, a token's name or a copy's record, though no key was ever put in by its step. Nothing is deleted by itself. Find out where the rows came from.
- The environment of the live service may be changed only by these signed steps. A change by hand at Archil can put a key in that no record knows of.

**The first switch to a login per program, and ending its logins if it fails.** The image a failed first switch goes back to does not know the new logins, so the operator ends them (`deploy/switch-logins.js`), over its own admin connection to the recorded database: direct TLS with the host name verified. Run the operator where that database can be reached; if the system's own certificate store is needed, set `NODE_OPTIONS=--use-system-ca`.

- Before anything changes, `update` connects and reads which database it is. It refuses with DB_CONNECT when it cannot, and with LOGINS_UNCLEAR when a launch login is there that it cannot account for. One of another attempt is accepted only when the record says that attempt was ended (`endedSwitches`), it cannot sign in and it has no session; otherwise nothing is touched, a session of it included. Archie keeps running as it was.
- The switch gets a random attempt id. It is written to the record first, then passed to the image as the last part of its start command, and every login the image makes carries it.
- The new image is accepted only when one launch of this attempt has a login for each program, each able to sign in, and `web` and `worker` are seen with a session on this database (LOGINS_MISSING, LOGINS_UNUSED). `web` drops its session after 30 quiet seconds, so `update` first asks it for a picture that does not exist, which makes it read the database. A gateway session is reported and not required: without a chat service it opens none, and a quiet one drops it too.
- If the switch fails, then under the same lock a start takes: a role `archie_fence_<attempt>` that cannot sign in is made, so that a late start of this attempt makes no logins (LOGIN_FENCED); then sign-in is turned off for this attempt's logins only, their sessions are ended and the roles dropped (one that will not drop stays, unable to sign in and with no session); then it counts that none can sign in and none has a session. The outcome is written to the record, and then the old image starts, whatever the outcome was. The fence role stays. The database part has a budget of 173 s; Archil's own answers and writing the record come on top.
- The last line gives both outcomes, the logins and the old image: `fallback complete: ...; old image healthy.` or `FALLBACK INCOMPLETE: ...`, with `logins not confirmed ended (<code>)` or `OLD IMAGE NOT CONFIRMED HEALTHY` or both, and the deployment, database, image and attempt.
- A first switch that a run left unfinished is never carried on. The next `update` takes it back (SWITCH_INTERRUPTED, or the step that failed), also when the database does not answer: the old image runs again, and its plan says so. That update asks the registry nothing, so it works while the registry is down; every update that starts the selected image still checks its labels first. Another switch is a new plan.
- After logins were not confirmed ended, the attempt stays in the record as `loginSwitch`. The next `update` ends its logins first and refuses with FALLBACK_INCOMPLETE if it still cannot; `clear-pending` does only that (and drops the pending image, if there is one that does not run).
- A failed later update needs none of this: the image it goes back to makes its own logins at start and ends all others.
- Limit: a program that holds the service's Archil key may be able to read the admin address through Archil. This ends leftovers and late restarts, not that.

**Rehearsing a failed first switch (test only).** `"rehearseFailure": "after-ready"` in a rehearsal's private settings makes `update` hold once the new image is healthy, its marker is read and its three logins are confirmed. It prints the sessions it just saw and the attempt id, and waits for the file `<record file>.captured` holding exactly that id, for at most 20 minutes. Then it always rejects the image (REHEARSED_FAILURE), ends the logins, starts the old image, and tries the login step of a late start of that attempt, which must be refused (`late start refused`). The choice is in the record with the attempt, so a run that stops during the hold is taken back by the next one, whatever its settings say. `"cleanup-unreachable"` does the same with a clean-up that cannot reach its database, so it ends FALLBACK INCOMPLETE. The plan shows the choice, and live settings refuse it.

**The image must carry the plan's release file (checked before any write).** The image build sets the label `org.archie.release-settings` to the sha256 of the `deploy/live-settings.json` it holds, and CI checks the label against the file inside the image. For `create` and `update` the operator reads the image's label from ghcr.io by digest (anonymous pull token, every byte verified against its digest) and refuses with SETTINGS_MISMATCH unless it equals the plan's file hash; an image with no label (built before the release file) refuses too. A registry that cannot be read refuses with IMAGE_LABEL. The started image's marker check stays as a second, after-start check.
