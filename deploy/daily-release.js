// The daily release, for the one who runs it (docs/operator-runbook.md, "The daily release").
//
//   prepare  SETTINGS RECORD FOLDER [--set NAME=VALUE]   everything up to the go: the release branch from main, its tests and image, the
//            read-only look at live, what goes out, and the question to Luca. Run again after a stop, it goes on where it was.
//   ready    FOLDER                                      after the go, right before the update: looks again, and refuses if anything moved.
//
// NOTHING HERE CHANGES LIVE, with or without a go: the only thing it sends anywhere is the new release branch. The update stays archil-cli.js
// with the fingerprint. The update deletes the backups of releases that are older than 7 days (release-backups.js), and says so in its plan and in the question.
//
// SETTINGS: the private settings of the last release. FOLDER: this release's own private folder; its settings.json is that file with the new
// image in it, as private as the first.
import { createHash, randomBytes } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ReleaseStop, describeFailure } from './hosting-reason.js';
import { MANIFESTS, checkImageSettings } from './image-label.js';
import { SETTING_NAMES, liveSettingsProblem } from './live-settings.js';

const SETTINGS_PATH = 'deploy/live-settings.json';
const SOURCE = /^ghcr\.io\/([a-z0-9-]+\/[a-z0-9._-]+)\/archie-host@sha256:[a-f0-9]{64}$/;
const CHECKS = ['test', 'e2e', 'image', 'publish']; // .github/workflows: all of them must have passed on the release commit
const WAIT_MS = 45 * 60_000;
const BOTS_MS = 7 * 60_000; // longer than bot-check.js gives itself

/** A program's output. Its own error text is not repeated: it can hold an address. */
export function program(file, args, { cwd, env = process.env, limitMs } = {}) {
  if (limitMs) return limited(file, args, { cwd, env, limitMs });
  return new Promise((done, failed) => {
    execFile(file, args, { cwd, env, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }, (error, stdout) => {
      if (error) failed(Object.assign(new ReleaseStop(`${file} ${args[0] === '-C' ? args[2] : args[0]} failed`), { stdout })); else done(stdout.trim());
    });
  });
}
/** For what may never hold up the release: no output, and at the limit it ends with everything it started. */
function limited(file, args, { cwd, env, limitMs }) {
  return new Promise((done, failed) => {
    const child = spawn(file, args, { cwd, env, stdio: 'ignore', detached: true });
    const stop = (why) => { clearTimeout(timer); failed(new ReleaseStop(`${file} ${why}`)); };
    const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } child.unref(); stop('took too long'); }, limitMs);
    child.on('error', () => stop('did not start'));
    child.on('exit', (code) => { if (code === 0) { clearTimeout(timer); done(''); } else stop('failed'); });
  });
}
// npm needs none of the operator's keys.
const withoutKeys = (env) => Object.fromEntries(Object.entries(env).filter(([name]) => !/KEY|TOKEN|SECRET|PASSWORD|DATABASE_URL/i.test(name)));

/** The digest of the image built from a commit, or null when there is none. The registry's bytes are hashed here, not its word taken. */
export async function imageOf(repository, commit, fetchImpl = fetch) {
  const get = (url, headers) => fetchImpl(url, { headers, signal: AbortSignal.timeout(20_000) });
  const answer = await get(`https://ghcr.io/token?service=ghcr.io&scope=repository:${repository}/archie-host:pull`, {});
  if (!answer.ok) throw new ReleaseStop('The registry gave no pull token');
  const { token } = await answer.json();
  const manifest = await get(`https://ghcr.io/v2/${repository}/archie-host/manifests/${commit}`, { Authorization: `Bearer ${token}`, Accept: MANIFESTS });
  if (manifest.status === 404) return null;
  if (!manifest.ok) throw new ReleaseStop('The registry did not return the image');
  return `ghcr.io/${repository}/archie-host@sha256:${createHash('sha256').update(Buffer.from(await manifest.arrayBuffer())).digest('hex')}`;
}

/** The release settings of this release: the live ones, with the asked changes and then a higher revision. */
export function nextSettings(live, changes) {
  const next = { ...live, env: { ...live.env } };
  for (const change of changes) {
    const [, name, value] = /^([A-Z0-9_]+)=(.*)$/.exec(change) ?? [];
    if (!SETTING_NAMES.includes(name)) throw new ReleaseStop('--set takes NAME=VALUE, for a name in the release settings');
    next.env[name] = value;
  }
  const changed = SETTING_NAMES.filter((name) => next.env[name] !== live.env[name]).map((name) => ({ name, from: live.env[name] ?? null, to: next.env[name] ?? null }));
  if (changed.length) next.revision = live.revision + 1;
  const problem = liveSettingsProblem(next);
  if (problem) throw new ReleaseStop(`The release settings do not fit this version of archie (${problem}): give the value with --set`);
  return { settings: next, changed };
}

/**
 * The private settings of this release: the last ones with the new image. They can repeat a release setting (live-settings.js,
 * withReleaseSettings), so one that --set changed is changed there too, if it was the live value. Any other difference stays, to be refused.
 */
export function privateSettings(settings, source, changed) {
  const repeated = changed.filter(({ name, from, to }) => from !== null && to !== null && settings.env?.[name] === from);
  return { ...settings, source, ...(repeated.length ? { env: { ...settings.env, ...Object.fromEntries(repeated.map(({ name, to }) => [name, to])) } } : {}) };
}

const plural = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;
const titled = (value) => (value === null ? 'not there' : value === '' ? 'empty' : value);

/** What Luca is asked: the question on its own first, then what they need to answer it (a `spindle need` file). */
export function goQuestion({ release, check, bots }) {
  const { changes, changed, foreign } = release;
  const { pending } = check;
  const parts = [plural(changes.length, 'change'), ...(changed.length ? [plural(changed.length, 'changed setting')] : []),
    ...(pending.length ? [plural(pending.length, 'database migration')] : [])];
  const list = (items) => items.map((item) => `- ${item}`);
  return [
    `OK to update the live archie to today's release, with ${parts.join(' and ')}?`,
    '---', '',
    '**What goes out**', '', ...(changes.length ? list(changes) : ['- No change in the code']), '',
    '**Settings**', '', ...(changed.length ? list(changed.map(({ name, from, to }) => `${name}: from ${titled(from)} to ${titled(to)}`)) : ['- No change']), '',
    '**Database and backups**', '',
    ...list([
      pending.length ? `Migrations ${pending.join(', ')}. archie takes a backup of the database first, and does not migrate without it.` : 'No migration, so archie takes no backup of its own at this start.',
      'Afterwards it deletes the backups that releases made more than 7 days ago, and always keeps the newest one that can be restored.',
    ]), '',
    '**If it fails**', '', '- The release that is live now starts again. Migrations that were applied stay.', '',
    ...(foreign.length ? ['**Not in main**', '', `- Live also has changes of its own to ${foreign.join(', ')}. This release is built from main and drops them.`, ''] : []),
    '**What was checked**', '', '- The tests and the image build passed on this very commit. The look at live only read, and changed nothing.',
    `- ${bots}`,
    `- This go is for commit ${check.commit.slice(0, 12)}, image ${check.source.split('sha256:')[1].slice(0, 12)} and plan ${check.updateFingerprint.slice(0, 12)} only.`, '',
  ].join('\n');
}

const megabytes = (bytes) => `${(bytes / 1e6).toFixed(1)} MB`;
/**
 * For the runner: the backups that releases made, and by name the ones that are too old. It is no list to delete by: names, times and sizes
 * don't tell which backup restore takes (archil-maintenance.js, trust). The update looks at that itself (release-backups.js).
 */
export function backupLines(releaseBackups) {
  const lines = [];
  for (const [slot, disk] of [['data', 'live\'s data disk'], ['backups', 'the backups disk']]) {
    const found = releaseBackups[slot];
    if (!found) { lines.push(`The release backups on ${disk} could not be listed: look at them yourself.`); continue; }
    const day = ({ at }) => new Date(at).toISOString().slice(0, 10);
    lines.push(`Release backups on ${disk}: ${found.length}${found.length ? `, ${megabytes(found.reduce((sum, { bytes }) => sum + bytes, 0))}, the oldest from ${day(found[0])}` : ''}.`);
    const overdue = found.filter((one) => one.overdue);
    if (overdue.length) {
      lines.push(`WARNING: ${overdue.length} of them ${overdue.length === 1 ? 'is' : 'are'} older than 7 days, and the update deletes them once a newer one can be restored:`,
        ...overdue.map((one) => `  ${one.name} (${day(one)}, ${megabytes(one.bytes)})`),
        'One that is still here after the update needs a clean-up, with its two sign-offs. This list can\'t tell which backups restore takes: make sure that the newest one it takes stays.');
    }
  }
  return lines;
}

// What the go is for. Copying an earlier backup meanwhile, or one getting older, is no reason to ask again.
const agreed = (check) => JSON.stringify({ ...check, uncopied: undefined, releaseBackups: undefined });

export function createDailyRelease({ root = fileURLToPath(new URL('..', import.meta.url)), run = program, fetchImpl = fetch, now = () => new Date(), wait = sleep, say = console.log } = {}) {
  const git = (...args) => run('git', ['-C', root, ...args]);
  const read = async (file) => { try { return await readFile(file, 'utf8'); } catch (error) { if (error?.code === 'ENOENT') return null; throw error; } };
  // A new file that nobody could have put there first: settings.json holds keys.
  const save = async (file, text) => {
    const fresh = `${file}.${randomBytes(8).toString('hex')}.new`;
    try { await writeFile(fresh, text, { mode: 0o600, flag: 'wx' }); await rename(fresh, file); } finally { await rm(fresh, { force: true }); }
  };
  /** Whoever can write in a folder above can put another one in this place. A sticky one above (like the system's temporary folder) lets nobody. */
  async function onlyOurs(path) {
    // The path itself must be the real one: a link on the way could sit in a folder that this does not look at.
    if (await realpath(path) !== path) throw new ReleaseStop(`${path} goes through a link: prepare again in a new folder`);
    for (let at = path; ; at = dirname(at)) {
      const { mode, uid } = await lstat(at);
      if (![0, process.getuid()].includes(uid) || (mode & 0o022 && !(mode & 0o1000 && at !== path))) throw new ReleaseStop(`Other users can change ${at}: use a place that only you can write to`);
      if (at === dirname(at)) return;
    }
  }
  /** The release folder: a real one of ours, private, and in no checkout of this repository. */
  async function privateFolder(where) {
    await mkdir(resolve(where), { recursive: true, mode: 0o700 });
    const info = await lstat(resolve(where));
    const folder = await realpath(where);
    if (!info.isDirectory() || info.mode & 0o077 || info.uid !== process.getuid()) throw new ReleaseStop('The release folder must be a folder of your own that is private (mode 700)');
    await onlyOurs(folder);
    const checkouts = (await git('worktree', 'list', '--porcelain', '-z')).split('\0').filter((line) => line.startsWith('worktree ')).map((line) => line.slice(9));
    for (const one of checkouts) {
      const path = relative(await realpath(one).catch(() => one), folder);
      if (path !== '..' && !path.startsWith('../')) throw new ReleaseStop('The release folder must be outside every checkout');
    }
    return folder;
  }
  const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

  /** The release branch whose image is live. Its commit says which main is live, and its file which settings. */
  async function liveBranch(repository, source) {
    const branches = (await git('for-each-ref', '--sort=-committerdate', '--count=40', '--format=%(objectname)', 'refs/remotes/origin/release/')).split('\n').filter(Boolean);
    for (let at = 0; at < branches.length; at += 8) {
      const some = branches.slice(at, at + 8);
      const found = (await Promise.all(some.map((commit) => imageOf(repository, commit, fetchImpl)))).indexOf(source);
      if (found >= 0) return some[found];
    }
    throw new ReleaseStop('No release branch has the image that the settings name as live. Give the settings of the last release');
  }

  async function freeBranch() {
    const taken = (await git('for-each-ref', '--format=%(refname)', 'refs/remotes/origin/release/', 'refs/heads/release/')).split('\n');
    const day = `release/daily-${now().toISOString().slice(0, 10)}`;
    const letter = [...'abcdefghijklmnopqrstuvwxyz'].find((l) => !taken.some((ref) => ref.endsWith(`/${day}${l}`)));
    if (!letter) throw new ReleaseStop('This day has no free release branch name');
    return `${day}${letter}`;
  }

  /** Makes the branch and its checkout: main as it is now, and one commit with the release settings. Sends nothing yet. */
  async function build(from, recordFile, folder, changes) {
    const repository = SOURCE.exec(from)?.[1];
    if (!repository) throw new ReleaseStop('The settings name no archie image');
    await git('fetch', '--quiet', 'origin');
    const live = await liveBranch(repository, from);
    const main = await git('rev-parse', 'origin/main');
    const base = await git('merge-base', live, main);
    const { settings, changed } = nextSettings(JSON.parse(await git('show', `${live}:${SETTINGS_PATH}`)), changes);
    // Squashed merges: one commit on main is one pull request, and its subject the title. Control characters would be somebody else's text in a terminal.
    // eslint-disable-next-line no-control-regex
    const titles = (await git('log', '--first-parent', '--reverse', '--format=%s', `${base}..${main}`)).split('\n').map((line) => line.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').trim()).filter(Boolean);
    if (!titles.length && !changed.length) throw new ReleaseStop('Nothing to release: live has everything that is in main');
    const foreign = (await git('diff', '--name-only', base, live)).split('\n').filter((file) => file && file !== SETTINGS_PATH);
    const branch = await freeBranch();
    const checkout = join(dirname(await realpath(root)), branch.replace('/', '-'));
    // The release folder gets the private settings: never inside the checkout that is about to be made, nor around it.
    if (await lstat(checkout).catch((error) => { if (error.code === 'ENOENT') return null; throw error; }) !== null) throw new ReleaseStop(`${checkout} is there already: use another release folder, or remove it`);
    await onlyOurs(await realpath(root)); // the new checkout goes next to it
    await git('worktree', 'add', '--quiet', '-b', branch, checkout, main);
    const there = (...args) => run('git', ['-C', checkout, ...args]);
    // Byte for byte the live file when nothing changed: the same revision must be the same file (archil.js update).
    await there('checkout', '--quiet', live, '--', SETTINGS_PATH);
    if (changed.length) await writeFile(join(checkout, SETTINGS_PATH), json(settings));
    await there('add', SETTINGS_PATH);
    await there('commit', '--quiet', '-m', `Release settings, revision ${settings.revision}${changed.length ? `: ${changed.map(({ name }) => name).join(', ')}` : ', unchanged'}`);
    const release = { repository, from, main, branch, checkout, commit: await there('rev-parse', 'HEAD'), record: resolve(recordFile), asked: changes, changes: titles, changed, foreign };
    await save(join(folder, 'release.json'), json(release));
    return release;
  }

  /** Waits for the tests and the image of exactly this commit. */
  async function passed({ repository, commit }) {
    const until = now().getTime() + WAIT_MS;
    for (let unanswered = 0, looks = 1; ; looks++) {
      let runs = [];
      try {
        runs = JSON.parse(await run('gh', ['api', `repos/${repository}/commits/${commit}/check-runs?per_page=100`])).check_runs;
        unanswered = 0;
      } catch (error) { if (++unanswered === 5) throw error; }
      const bad = runs.find(({ status, conclusion }) => status === 'completed' && !['success', 'skipped', 'neutral'].includes(conclusion));
      if (bad) throw new ReleaseStop(`The check "${bad.name}" did not pass on the release commit`);
      if (runs.every(({ status }) => status === 'completed') && CHECKS.every((name) => runs.some((one) => one.name === name && one.conclusion === 'success'))) return;
      if (now().getTime() > until) throw new ReleaseStop('The checks are still not done. Run prepare again to go on waiting');
      // Without a word for 90 s, whatever runs this may give up on it.
      if (looks % 3 === 0) say(`Still waiting for ${runs.filter(({ status }) => status !== 'completed').map(({ name }) => name).join(', ') || 'GitHub to list the checks'}`);
      await wait(20_000);
    }
  }

  // Always anew from the lockfile, and without any package's scripts (none needs one): nothing of theirs runs beside the private files.
  async function install(checkout) {
    await onlyOurs(checkout);
    for (let left = 3; ; left--) {
      try { await run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: checkout, env: withoutKeys(process.env) }); return; } catch (error) { if (left <= 1) throw error; }
    }
  }

  /**
   * What the bots of this release do (bot-check.js), in one line. It is there to be read: whatever comes of it, the release goes on. Not asked again
   * for the same commit once it is known. It gets none of the operator's keys. Only for a checkout that asMade() has just looked at.
   */
  async function tryBots(folder, { checkout, commit }) {
    const file = join(folder, 'bots.json');
    const known = async () => { try { return JSON.parse(await read(file)); } catch { return null; } };
    const before = await known();
    if (before?.checked && before.commit === commit) return before.line;
    say('Trying the bots of this release (about a minute)');
    const still = setInterval(() => say('Still trying the bots'), 60_000);
    try {
      await rm(file, { force: true });
      await run(process.execPath, [join(checkout, 'deploy/bot-check.js'), file], { cwd: checkout, env: withoutKeys(process.env), limitMs: BOTS_MS });
      const result = await known();
      await save(file, json({ commit, ...result }));
      return result.line;
    } catch { return 'Bots: not checked (the check did not finish).'; } finally { clearInterval(still); }
  }

  /** Is the checkout still exactly the commit that was tested? */
  async function asMade({ checkout, commit }) {
    await onlyOurs(checkout);
    if (await git('-C', checkout, 'rev-parse', 'HEAD') !== commit || await git('-C', checkout, 'status', '--porcelain') !== '') throw new ReleaseStop('The release\'s checkout is not as it was made');
  }

  // Run by the release's own code, from its own checkout: that is what the update will be, and the plan names its commit.
  // It gets the operator's keys, so it is looked at again right before.
  async function look(folder, release) {
    const { checkout } = release;
    await asMade(release);
    let out;
    try { out = await run(process.execPath, ['--use-system-ca', join(checkout, 'deploy/daily-release.js'), 'check', folder], { cwd: checkout }); } catch (error) {
      throw new ReleaseStop(/^REFUSED (.*)$/m.exec(error.stdout ?? '')?.[1] ?? 'The look at live did not finish', { cause: error });
    }
    return JSON.parse(out.split('\n').at(-1));
  }

  const commands = (folder, { checkout, record }, { updateFingerprint }) => {
    const quoted = (path) => `'${path.replaceAll('\'', '\'\\\'\'')}'`;
    return [`cd ${quoted(checkout)}`, `node --use-system-ca deploy/daily-release.js ready ${quoted(folder)}`,
      `node --use-system-ca deploy/archil-cli.js update ${quoted(join(folder, 'settings.json'))} ${quoted(record)} --confirm ${updateFingerprint}`].join(' &&\n  ');
  };

  return {
    async prepare(settingsFile, recordFile, where, changes = []) {
      const folder = await privateFolder(where);
      const settings = JSON.parse(await readFile(settingsFile, 'utf8')); // read once: what is copied is what was looked at
      const before = await read(join(folder, 'release.json'));
      const release = before ? JSON.parse(before) : await build(settings.source, recordFile, folder, changes);
      if (before && (JSON.stringify(release.asked) !== JSON.stringify(changes) || release.record !== resolve(recordFile))) throw new ReleaseStop('This folder is for a release with other --set values or another record. Use a new folder');
      if (settings.source !== release.from) throw new ReleaseStop('The settings changed since this release was started. Use a new folder');
      say(`Release ${release.branch}, commit ${release.commit.slice(0, 12)}`);
      await git('push', '--quiet', 'origin', `${release.commit}:refs/heads/${release.branch}`);
      say('Waiting for its tests and image (about 10 minutes) and installing its packages');
      await Promise.all([passed(release), install(release.checkout)]);
      const source = await imageOf(release.repository, release.commit, fetchImpl);
      if (!source) throw new ReleaseStop('The checks passed, but the registry has no image of the release commit');

      await asMade(release);
      const bots = await tryBots(folder, release);

      // Everything in the private settings stays as it was, but for the image and what --set changed.
      await privateFolder(folder); // still outside every checkout, now that there is one more
      await save(join(folder, 'settings.json'), json(privateSettings(settings, source, release.changed)));
      const check = await look(folder, release);
      const earlier = await read(join(folder, 'check.json'));
      const other = earlier !== null && agreed(JSON.parse(earlier)) !== agreed(check);
      await save(join(folder, 'check.json'), json(check));
      await save(join(folder, 'go-question.md'), goQuestion({ release, check, bots }));
      await save(join(folder, 'after-the-go.txt'), `${commands(folder, release, check)}\n`);

      await git('fetch', '--quiet', 'origin');
      const later = Number(await git('rev-list', '--count', '--first-parent', `${release.main}..origin/main`));
      say(['', `READY TO ASK. Nothing on live has changed. The question is in ${join(folder, 'go-question.md')}`, bots,
        ...(other ? ['IT IS ANOTHER ONE THAN LAST TIME: a go given for the earlier one does not count.'] : []),
        'Add to it what this cannot know: what is off until somebody switches it on, and what was never tried on live.',
        ...(later ? [`Main has ${plural(later, 'newer change')} that ${later === 1 ? 'is' : 'are'} not in this release.`] : []),
        ...(check.uncopied ? ['An earlier backup has no copy on the backups disk (copy-backups says which).'] : []),
        ...(check.pending.length ? [] : ['No migration is pending, so archie takes no backup at this start: take the daily one yourself.']),
        ...backupLines(check.releaseBackups),
        `After the go, and not before, once: the commands in ${join(folder, 'after-the-go.txt')}`].join('\n'));
    },

    async ready(where) {
      const folder = await privateFolder(where);
      const release = JSON.parse(await readFile(join(folder, 'release.json'), 'utf8'));
      const prepared = JSON.parse(await readFile(join(folder, 'check.json'), 'utf8'));
      const check = await look(folder, release);
      if (agreed(check) !== agreed(prepared)) throw new ReleaseStop('Something moved since the go was asked for: prepare again and ask again');
      say(`READY: live is as it was when the go was asked for. Update ${check.updateFingerprint}`);
    },
  };
}

/** Inside the release's checkout: one line of JSON, or REFUSED with a sentence of ours. */
async function check(folder) {
  const [{ runHostingOperation }, { checkLive }] = await Promise.all([import('./archil-operator.js'), import('./daily-check.js')]);
  const release = JSON.parse(await readFile(join(folder, 'release.json'), 'utf8'));
  const { usedFile } = await import('./secrets-file.js');
  const checkImage = (cfg, state) => checkImageSettings(cfg, { secretsFile: usedFile(state.secretsFile) !== undefined, people: state.peopleList !== undefined });
  const result = await runHostingOperation({ action: 'status', settingsFile: join(folder, 'settings.json'), recordFile: release.record,
    operate: (context) => checkLive(context, { from: release.from, commit: release.commit, recordFile: release.record, checkImage }) });
  console.log(JSON.stringify(result));
}

async function main([command, ...rest]) {
  if (command === 'check' && rest.length === 1) return check(resolve(rest[0]));
  if (command === 'ready' && rest.length === 1) return createDailyRelease().ready(rest[0]);
  const [settingsFile, recordFile, folder, ...options] = rest;
  const changes = options.filter((_, at) => at % 2 === 1);
  if (command !== 'prepare' || !folder || options.length % 2 || options.some((o, at) => at % 2 === 0 && o !== '--set')) {
    throw new ReleaseStop('Use: prepare SETTINGS RECORD FOLDER [--set NAME=VALUE], or ready FOLDER');
  }
  return createDailyRelease().prepare(settingsFile, recordFile, folder, changes);
}

if (process.argv[1] && import.meta.url === pathToFileURL(await realpath(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    // Anything that is not a sentence of ours can carry an address or an id: then only its fixed reason (hosting-reason.js).
    const why = error instanceof ReleaseStop ? error.message : `Something did not answer or could not be read. ${describeFailure(error)}`;
    if (process.argv[2] === 'check') console.log(`REFUSED ${why}`);
    else console.error(`STOPPED: ${why}\nNothing on live has changed.`);
    process.exitCode = 1;
  });
}
