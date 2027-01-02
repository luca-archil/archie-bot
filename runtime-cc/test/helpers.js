import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, chmod } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { runClaudeCode } from '../src/index.js';

// A made-up token planted in the test home's login file. It must never show up in anything the runner
// returns or writes.
export const FAKE_TOKEN = 'sk-ant-oat01-FAKE-fixture-token-do-not-log-7f3a';
const FAKE = fileURLToPath(new URL('./fake-claude.mjs', import.meta.url));
const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));

/** A bot disk, a profile disk and a home disk with a (fake) Claude login, as temp folders. */
/**
 * A bot, user and home folder with a fake login. `dirs` places them on existing folders (the step-4 gate: mounted
 * disks, with the profile read-only and already seeded) instead of under the temp base; those aren't removed.
 */
export async function makeEnv(dirs = null) {
  const base = await mkdtemp(path.join(os.tmpdir(), 'archie-cc-'));
  const env = {
    base,
    botDir: path.join(base, 'bot'),
    userDir: path.join(base, 'user'),
    homeDir: path.join(base, 'home'),
    ...dirs,
    cleanup: () => rm(base, { recursive: true, force: true }),
  };
  await mkdir(path.join(env.botDir, 'memory'), { recursive: true });
  await mkdir(path.join(env.botDir, 'workspace'), { recursive: true });
  await writeFile(path.join(env.botDir, 'AGENTS.md'), 'You help the user plan their day.\n');
  if (!dirs) {
    await mkdir(path.join(env.userDir, 'profile'), { recursive: true });
    await writeFile(path.join(env.userDir, 'profile', 'index.md'), '- name: Sam\n');
  }
  await mkdir(path.join(env.homeDir, '.claude'), { recursive: true });
  const login = path.join(env.homeDir, '.claude', '.credentials.json');
  await writeFile(login, JSON.stringify({ claudeAiOauth: { accessToken: FAKE_TOKEN, refreshToken: `${FAKE_TOKEN}-refresh` } }));
  await chmod(login, 0o600);
  return env;
}

let n = 0;
/** A `claude` executable that replays fixtures/<name>.jsonl. `.args()` returns what it was started with. */
export async function fakeClaude(env, name) {
  n += 1;
  const bin = path.join(env.base, `claude-${n}.sh`);
  const argsOut = path.join(env.base, `claude-${n}-args.json`);
  const q = (s) => `'${s.replaceAll("'", `'\\''`)}'`;
  await writeFile(bin, `#!/bin/sh\nexec ${q(process.execPath)} ${q(FAKE)} ${q(path.join(FIXTURES, `${name}.jsonl`))} ${q(argsOut)} "$@"\n`);
  await chmod(bin, 0o755);
  return { bin, argsFile: argsOut, args: async () => JSON.parse(await readFile(argsOut, 'utf8')) };
}

/** What Claude Code leaves on the home disk of a session with the bot, as far as the runner looks. */
export async function keptSession(env, id) {
  const dir = path.join(env.homeDir, '.claude', 'projects', 'bot');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, `${id}.jsonl`), '');
}

/** Run one event through the runner with the fake claude replaying `fixture`. */
export async function runFixture(env, fixture, opts = {}) {
  const fake = await fakeClaude(env, fixture);
  const texts = [];
  const result = await runClaudeCode({
    botDir: env.botDir,
    userDir: env.userDir,
    homeDir: env.homeDir,
    event: { kind: 'message', text: 'hi' },
    claudeBin: fake.bin,
    allowSharedFilesystem: true,
    onText: (t) => texts.push(t),
    ...opts,
  });
  return { result, texts, fake };
}

/** Every file under `dir` whose bytes contain `needle`. */
export async function filesContaining(dir, needle) {
  const hits = [];
  for (const e of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const p = path.join(e.parentPath, e.name);
    if ((await readFile(p)).includes(needle)) hits.push(p);
  }
  return hits;
}

export const readJson = async (p) => JSON.parse(await readFile(p, 'utf8'));
export const readLines = async (p) => (await readFile(p, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
