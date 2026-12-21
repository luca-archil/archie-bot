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

Run from a clean checkout of the commit you are releasing:

```sh
node --use-system-ca deploy/archil-cli.js plan <settings.json> <record.json> <action>
node --use-system-ca deploy/archil-cli.js <action> <settings.json> <record.json> --confirm <fingerprint>
node --use-system-ca deploy/archil-cli.js status   <settings.json> <record.json>
node --use-system-ca deploy/archil-cli.js diagnose <settings.json> <record.json> <image id>
```

Actions: `create`, `update`, `restore <backup>`, `clear-pending`, `adopt`, `secrets`. `status` and `diagnose` only read.
Clean-up is its own entry point (`deploy/archil-cleanup.js plan|apply`) and the only one that can delete.

Things that catch people:

- The folder holding the settings and record files must be **mode 0700**, or `plan` refuses (reason `UNCODED`).
- `update` needs a record whose `configured` is true (set only after the service's ready check passes), a backup key, a
  `migrationPolicy` of `backward-compatible`, and `pg_dump` 17 on the PATH.
- The live service's environment changes only through `secrets`. It resends the whole environment, because reads never
  return it. `update` sends only the image and command.
- Keep the settings and record files outside the repo and off any shared channel.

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
7. **Check afterwards.** The service answers its health check, and the day log shows a clean start.
8. **Hand it to the owner to try.** Don't release the next feature until they say it's good.

If a start fails its ready check, the update rolls back; the pre-migration backup is taken before anything changes.

## Rule-5 probe runs (security runs)

The isolation probe checks that the separate-users setup works on Archil before own Discord apps are released. It
uses only dummy files in a folder next to the vault file on the data disk; it touches no real bot, token or database.

How to run it:

1. Use a **test rehearsal** with the rehearsal key and a full (not health-only) start. It refuses live mode.
2. Build the settings from a commit at or after the probe's merge, with `ARCHIE_PROBE=isolation` and nothing else changed.
   Use a dummy runtime key and a dummy backup key. Keep the keeper off.
3. Make the plan, get the lead's OK on the fingerprint, then create.
4. **Expect the create to end with exit 1 after about 12 minutes.** The probe never answers the health check, so the wait
   fails by design. The record is then not `configured`, so `update` on that rehearsal is refused; use a fresh create for
   the next run.
5. Read the result with `diagnose` on the recorded image (next section). The probe prints one line per check:
   `probe: PASS <check>` or `probe: FAIL <check>`, then `probe: ALL PASS` or `probe: FAILED`. It then stays idle.
6. **Retain only.** The SDK cannot stop a service, only update or delete it, and delete is out for a security run. The
   probe services stay running, and clean-up removes them later.
7. If any check fails, own Discord apps stay off and their release is held. A failed group check also prints the error
   codes and a control run on a local disk, so you can tell the data disk from the code.

Record the lines (check names and PASS or FAIL only) in the run's result note.

## Where the logs and diagnose output are

- The service writes **day logs on its data disk**: `logs/YYYY-MM-DD.log`, kept for a week. The release opens them before
  the pre-migration backup, so a start that stops early still says why.
- **`diagnose <settings> <record> <image id>`** reads those logs and the recorded state, read-only. It prints JSON with
  the image, release, any failure marker, and for each day the log lines. Log text is scanned and redacted before it is
  shown.
- Diagnose output can include operational detail. **Save it to a notes file, not to a PR or a channel.** Scan it before
  you share any part of it. A whole-account inventory stays private.
- The console cannot be read from the CLI. If a program writes only to the console, diagnose won't see it; the program
  has to write to the day log.
- `status` shows what the record says exists.

## Clean-up, by recorded ids only

Clean-up is for **test rehearsals** the team created; it refuses anything else.

1. List what to remove from the **record files**, not from a search of the account. Every ID comes from the record made at
   creation.
2. Put the oldest and abandoned rehearsals first, and say which are still running on purpose.
3. Run `deploy/archil-cleanup.js plan <settings> <record>` and read what it will delete.
4. Get two members other than the runner to confirm the fingerprint.
5. Run `apply` with `--confirm <fingerprint>` once.
6. Update the notes: what was removed, by ID, and what is left.

Never delete a disk, service, sandbox or image because it "looks like ours". If it isn't in a record, leave it.
Clean-up is not part of a security run.

## When something goes wrong

- Stop. Don't retry the same action blind.
- Read `status`, then `diagnose`, and save the output to notes.
- Report the exact message to the lead and the builder. Never fake a result.
- A rehearsal that is "stuck" is not a reason to touch a resource that isn't in the record.
