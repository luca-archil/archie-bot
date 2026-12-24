// The isolation pass: what the launcher (start.js) found when it looked at the three programs it started, and how the operator reads it.
// Red Team, Dec 23 (plan/own-app-release.md): the verdict comes from the launcher, for one startup, and any restart ends it.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { USERS } from './isolate.js';
import { sayTaken } from './own-backup.js';

export const PROGRAMS = Object.freeze(['gateway', 'web', 'worker']);
const HEX = /^[a-f0-9]{32}$/;
/** What only web and worker may be given: the two vaults' keys and places. */
const VAULTS = ['ARCHIE_DISCORD_KEY', 'ARCHIE_DISCORD_FILE', 'ARCHIE_VAULT_KEY', 'ARCHIE_VAULT_FILE'];

/** Which of the vaults' names a program was started with, for the look below: names only, never a value. */
export const vaultNames = (env) => VAULTS.filter((name) => env[name] !== undefined);

/** The system's own word on a process (/proc/<pid>/status): it is the given user and nothing else, with no capability, and `parent` started it. */
export function runsAs(status, user, parent) {
  const line = (name) => new RegExp(`^${name}:[ \\t]*(.*)$`, 'm').exec(status)?.[1].trim();
  const all = (name, id) => { const ids = line(name)?.split(/\s+/); return ids?.length === 4 && ids.every((x) => x === String(id)); }; // real, effective, saved, file system
  return all('Uid', user.uid) && all('Gid', user.gid) && line('Groups') === ''
    && ['CapInh', 'CapPrm', 'CapEff', 'CapAmb'].every((name) => /^0+$/.test(line(name) ?? ''))
    && (parent === undefined || line('PPid') === String(parent));
}

/**
 * The launcher's look at its actual children: each its own user, this process none of theirs, and the vaults' keys given to web and
 * worker only. A child that ended keeps its number until this process has noticed, so a number is never another process's.
 * @param {{ pids: Record<string, number>, given: Record<string, string[]>, self?: number, read?: (pid: number) => string }} o
 * @returns {string|undefined}   what is not as it must be, in fixed words; undefined when all of it is
 */
export function notApart({ pids, given, self = process.pid, read = (pid) => readFileSync(`/proc/${pid}/status`, 'utf8') }) {
  const is = (pid, user, parent) => { try { return Number.isInteger(pid) && runsAs(read(pid), user, parent); } catch { return false; } };
  const wrong = PROGRAMS.find((name) => !is(pids[name], USERS[name], self));
  if (wrong) return wrong;
  if (!is(self, USERS.supervisor)) return 'launcher';
  if (given.gateway.length || given.web.includes('ARCHIE_DISCORD_KEY') !== given.worker.includes('ARCHIE_DISCORD_KEY')) return 'keys';
  return undefined;
}

/** Names the three logins of one startup without saying them: the operator finds the same three in the database (live-rights.js). */
export const loginsDigest = (startup, logins) => createHash('sha256').update(JSON.stringify([startup, PROGRAMS.map((name) => logins[name])])).digest('hex');

/** The pass as headers of the launcher's own health answer. nonce: the asker's, so that no stored answer can pass for this one.
 * backup: what this start's backup step handed over (own-backup.js). Said only with the pass: without programs apart, one could speak for the launcher. */
export function passHeaders(pass, { settings, nonce, backup } = {}) {
  if (!pass) return {};
  return {
    'cache-control': 'no-store', 'x-archie-isolation': 'proven', 'x-archie-startup': pass.startup, 'x-archie-logins': pass.logins,
    'x-archie-discord-key': pass.discordKey ? 'web-worker' : 'absent',
    ...(/^[a-f0-9]{64}$/.test(settings ?? '') ? { 'x-archie-settings': settings } : {}), ...(HEX.test(nonce ?? '') ? { 'x-archie-nonce': nonce } : {}),
    ...(backup !== undefined && HEX.test(nonce ?? '') ? { 'x-archie-backup': sayTaken(backup) } : {}),
  };
}
