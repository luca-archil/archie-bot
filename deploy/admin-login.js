// The admin database login (the hosting's own DATABASE_URL), kept away from the programs: what of it to look for, the environment
// without it, and whether a process still shows it. Used by the release step (release.js) and the launcher (start.js).
import { readFile, readdir } from 'node:fs/promises';

/** The admin's passwords as they can appear: in the address or its query, encoded or not. */
export function adminSecrets(adminUrl) {
  if (!adminUrl) return [];
  const url = new URL(adminUrl);
  const inQuery = [...url.search.slice(1).split('&')].filter((p) => p.startsWith('password=')).map((p) => p.slice('password='.length));
  const written = [url.password, ...inQuery];
  return [...new Set([...written, decodeURIComponent(url.password), ...url.searchParams.getAll('password')])].filter(Boolean);
}

/** The names in an environment that hold an admin address, a PostgreSQL setting, or the admin's password under any name. */
export function adminNames(env, adminUrl) {
  const secrets = adminSecrets(adminUrl);
  return Object.keys(env).filter((name) => /DATABASE_URL$|^PG/.test(name) || secrets.some((secret) => String(env[name]).includes(secret)));
}

/** Whether this process's user can read the admin's password in the environment any process was started with, its own included. */
export async function adminLoginReadable(adminUrl, proc = '/proc') {
  const secrets = adminSecrets(adminUrl);
  if (!secrets.length) return false;
  for (const pid of await readdir(proc)) {
    if (!/^\d+$/.test(pid)) continue;
    const given = await readFile(`${proc}/${pid}/environ`, 'utf8').catch(() => ''); // not ours to read, or gone
    if (secrets.some((secret) => given.includes(secret))) return true;
  }
  return false;
}
