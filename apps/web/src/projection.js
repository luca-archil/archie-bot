// What the gateway may know of the vault for own apps: the current tokens of each own Discord or Slack app that is installed and in use, and
// nothing else. The canonical vault and the database stay the source of truth. The web process publishes this copy; the gateway
// only reads it. It is sealed as one piece under its own key (made fresh at each start of the service, passed to web and gateway
// only), so a stale, cut or swapped file is refused, never half used.
//
// Where it lives: a folder only web may write, which the gateway reaches through its own main group (deploy/isolate.js makes it:
// the owner is web, the group the gateway's, mode 0710, under a parent that is root's). The file inside has mode 0644: it is the
// folder that closes it, so web never needs to change a file's group. A new copy is staged in that folder and renamed into place.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import fs, { readFile, rename, unlink } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { tokenName } from '@archie/discord';
import { ownTokenName } from '@archie/slack';

export const FILE = 'current';
const STAGE = '.next';
const AAD = Buffer.from('archie-gateway-projection-v1');

/** Not published (yet), too old, or not ours: the caller waits and tries again. It must never read this as "the token is gone". */
export class ProjectionUnavailable extends Error {
  constructor(why) { super(`the gateway's copy of the Discord tokens is not usable: ${why}`); this.name = 'ProjectionUnavailable'; }
}

const keyOf = (key) => {
  const k = Buffer.from(String(key ?? ''), 'base64');
  if (k.length !== 32) throw new Error('ARCHIE_GATEWAY_KEY must be 32 bytes in base64');
  return k;
};
const seal = (key, value) => {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv).setAAD(AAD);
  return Buffer.concat([iv, c.update(JSON.stringify(value), 'utf8'), c.final(), c.getAuthTag()]).toString('base64');
};
const unseal = (key, text) => {
  const b = Buffer.from(text, 'base64');
  const d = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12)).setAAD(AAD).setAuthTag(b.subarray(-16));
  return JSON.parse(Buffer.concat([d.update(b.subarray(12, -16)), d.final()]).toString('utf8'));
};

/**
 * The gateway's side: read only. get(name) is the token, null when the copy is fresh and says the vault has none for it, and
 * throws ProjectionUnavailable for anything else (no file, too old, cannot be opened, the name is not in it).
 * @param {{ dir: string, key: string, maxAgeMs?: number, now?: () => number }} o
 */
export function openProjection({ dir, key, maxAgeMs = 90_000, now = Date.now }) {
  const secret = keyOf(key);
  return {
    async get(name) {
      let body;
      try { body = unseal(secret, await readFile(join(dir, FILE), 'utf8')); } catch (error) {
        throw new ProjectionUnavailable(error?.code === 'ENOENT' ? 'not published yet' : 'it could not be read');
      }
      if (typeof body?.at !== 'number' || now() - body.at > maxAgeMs || body.at - now() > 60_000) throw new ProjectionUnavailable('it is out of date');
      if (Object.hasOwn(body.tokens ?? {}, name)) return String(body.tokens[name]);
      if ((body.missing ?? []).includes(name)) return null;
      throw new ProjectionUnavailable('this app is not in it yet');
    },
  };
}

/**
 * The web side. Every look at the database (cheap) decides whether the copy has to change; it is also written again now and then, so
 * that the gateway can tell a living web process from a dead one. Only apps that are installed (status ok), whose bot and owner are
 * not being deleted, are in it, each by the exact owner, bot, app and generation the gateway asks for. A token the canonical vault does
 * not have is listed as missing, which the gateway reads as a broken app. If the vault cannot be read, nothing is written and the old
 * copy ages out: the gateway waits.
 * @param {{ dir: string, key: string, db: { query: Function }, vault: { get: (name: string) => Promise<string|null> }, log?: Function, everyMs?: number, beatMs?: number, now?: () => number }} o
 */
export function createPublisher({ dir, key, db, vault, log = () => {}, everyMs = 5_000, beatMs = 30_000, now = Date.now }) {
  const secret = keyOf(key);
  let last = '';
  let wroteAt = 0;
  let timer = null;
  let running = null;
  let closed = false;
  const snapshot = async () => {
    const { rows } = await db.query(`SELECT a.surface, a.user_id, a.bot_id, a.app_id, a.version FROM (
        SELECT 'discord' AS surface, user_id, bot_id, app_id, version, status FROM bot_discord_apps
        UNION ALL SELECT 'slack', user_id, bot_id, app_id, version, status FROM bot_slack_apps) a
      JOIN bots b ON b.id = a.bot_id AND b.deleted_at IS NULL JOIN users u ON u.id = a.user_id AND u.deleting_at IS NULL
      WHERE a.status = 'ok' ORDER BY a.surface, a.bot_id, a.version`);
    return rows;
  };
  const same = (x, y) => x.length === y.length && x.every((r, i) => r.surface === y[i].surface && r.user_id === y[i].user_id && r.bot_id === y[i].bot_id && r.app_id === y[i].app_id && r.version === y[i].version);
  // One launcher run has one folder and one key; the web program restarting under it keeps both, so it keeps its record (and what it holds).
  const runtime = createHash('sha256').update(key).digest('hex').slice(0, 32);
  const host = hostname();
  let registered = false;
  let lost = false;
  /**
   * This run's record. Another run's record is never dropped here: a folder that is missing from this machine, or a machine with the same
   * name, does not show that the other copy and its key are gone. Only that run's own stop() (file removed first) or an operator who has
   * stopped it and removed its folder drops it; until then account deletion waits on it. host and dir are kept to tell the operator which.
   */
  async function register() {
    if (registered) return;
    await db.query('INSERT INTO gateway_copy_ack (runtime, holds, host, dir) VALUES ($1, \'{}\', $2, $3) ON CONFLICT (runtime) DO NOTHING', [runtime, host, dir]);
    registered = true;
  }
  async function once() {
    if (lost) throw new Error('the record of this copy is gone: another run retired it');
    await register();
    const began = (await db.query('SELECT clock_timestamp() AS at')).rows[0].at;
    let rows = await snapshot();
    const names = (list) => list.map((r) => (r.surface === 'slack' ? ownTokenName : tokenName)({ userId: r.user_id, botId: r.bot_id, appId: r.app_id, gen: r.version }));
    const owners = (list) => [...new Set(list.map((r) => r.user_id))];
    const signature = names(rows).join('\n');
    if (signature === last && now() - wroteAt < beatMs) return false;
    let tokens;
    let missing;
    let left;
    // The tokens are read after the look at the apps, and what may be in the file is recorded (holds) before the file is written. Then the apps
    // are looked at once more: if they changed, the look is taken again. So a person whose account deletion began before that last look is
    // never written; and one whose deletion began after it is in `holds`, which the deletion waits on.
    for (let tries = 0; ; tries++) {
      tokens = {};
      missing = [];
      left = false;
      for (const name of names(rows)) {
        let token;
        try { token = await vault.get(name); } catch { left = true; continue; } // one name that cannot be read is left out, so the gateway waits for it; the rest still go
        if (token) tokens[name] = token; else missing.push(name);
      }
      const { rowCount } = await db.query(`UPDATE gateway_copy_ack SET holds = ARRAY(SELECT DISTINCT x FROM unnest(holds || $2::uuid[]) x), beat_at = clock_timestamp() WHERE runtime = $1`, [runtime, owners(rows)]);
      if (!rowCount) { // never re-made quietly (that would clear what others hold); this run stops writing, and takes its copy away
        lost = true;
        await unlink(join(dir, FILE)).catch(() => {});
        throw new Error('the record of this copy is gone: another run retired it');
      }
      const again = await snapshot();
      if (same(rows, again)) break;
      if (tries >= 3) throw new Error('the apps keep changing');
      rows = again;
    }
    const stage = join(dir, STAGE);
    await unlink(stage).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    const handle = await fs.open(stage, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
    try {
      await handle.chmod(0o644); // not the umask's
      await handle.writeFile(seal(secret, { at: now(), tokens, missing }));
      await handle.sync();
    } finally { await handle.close(); }
    await rename(stage, join(dir, FILE));
    // Confirmed: the file holds exactly these owners now. If this does not get through, `holds` stays what it was (a superset) and the next look writes again.
    await db.query('UPDATE gateway_copy_ack SET holds = $2::uuid[], confirmed_at = $3, beat_at = clock_timestamp() WHERE runtime = $1', [runtime, owners(rows), began]);
    last = left ? '' : signature; // a name that could not be read is tried again at the next look
    wroteAt = now();
    return true;
  }
  const look = () => (running ??= once().catch((error) => { log('could not publish the gateway copy', { error: error.message }); return false; }).finally(() => { running = null; }));
  return {
    publish: look,
    start() {
      const loop = () => { timer = setTimeout(async () => { await look(); if (!closed) loop(); }, everyMs); timer.unref?.(); };
      look().finally(() => { if (!closed) loop(); });
    },
    /** The file is removed first; only then does this run stop holding anyone. If it cannot be removed, the row stays. */
    async stop() {
      closed = true; clearTimeout(timer); await running;
      if (!registered) return;
      try {
        await unlink(join(dir, FILE)).catch((error) => { if (error.code !== 'ENOENT') throw error; });
        await unlink(join(dir, STAGE)).catch((error) => { if (error.code !== 'ENOENT') throw error; });
        await db.query('DELETE FROM gateway_copy_ack WHERE runtime = $1', [runtime]);
      } catch (error) { log('could not retire the gateway copy', { error: error.message }); }
    },
  };
}
