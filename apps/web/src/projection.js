// What the gateway may know of the Discord vault: the current bot token of each own Discord app that is installed and in use, and
// nothing else. The canonical vault and the database stay the source of truth. The web process publishes this copy; the gateway
// only reads it. It is sealed as one piece under its own key (made fresh at each start of the service, passed to web and gateway
// only), so a stale, cut or swapped file is refused, never half used.
//
// Where it lives: a folder only web may write, which the gateway reaches through its own main group (deploy/isolate.js makes it:
// the owner is web, the group the gateway's, mode 0710, under a parent that is root's). The file inside has mode 0644: it is the
// folder that closes it, so web never needs to change a file's group. A new copy is staged in that folder and renamed into place.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import fs, { readFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tokenName } from '@archie/discord';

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
    const { rows } = await db.query(`SELECT a.user_id, a.bot_id, a.app_id, a.version, clock_timestamp() AS at FROM bot_discord_apps a
      JOIN bots b ON b.id = a.bot_id AND b.deleted_at IS NULL JOIN users u ON u.id = a.user_id AND u.deleting_at IS NULL
      WHERE a.status = 'ok' ORDER BY a.bot_id, a.version`);
    return rows;
  };
  const same = (x, y) => x.length === y.length && x.every((r, i) => r.user_id === y[i].user_id && r.bot_id === y[i].bot_id && r.app_id === y[i].app_id && r.version === y[i].version);
  async function once() {
    const began = (await db.query('SELECT clock_timestamp() AS at')).rows[0].at;
    let rows = await snapshot();
    const names = (list) => list.map((r) => tokenName({ userId: r.user_id, botId: r.bot_id, appId: r.app_id, gen: r.version }));
    const signature = names(rows).join('\n');
    if (signature === last && now() - wroteAt < beatMs) {
      // Nothing changed, so the copy still shows what a look now would: that is said too, so a deletion waiting for a newer look need not wait for the beat.
      await db.query('UPDATE gateway_copy_ack SET snapshot_at = $1, beat_at = clock_timestamp() WHERE id = 1 AND snapshot_at <= $1', [began]);
      return false;
    }
    let tokens;
    let missing;
    let left;
    // The tokens are read after the look at the apps; if the apps changed meanwhile (an app removed, a token rotated, an owner deleted), what was
    // read may be what should no longer be there, so the look is taken again (a few times) before anything is written.
    for (let tries = 0; ; tries++) {
      tokens = {};
      missing = [];
      left = false;
      for (const name of names(rows)) {
        let token;
        try { token = await vault.get(name); } catch { left = true; continue; } // one name that cannot be read is left out, so the gateway waits for it; the rest still go
        if (token) tokens[name] = token; else missing.push(name);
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
    // The acknowledgment: this copy was looked at from `began` on and holds these owners' tokens. A look that began earlier than one already
    // acknowledged never replaces it (a late, slow publish cannot show an older view as the newest).
    await db.query(`INSERT INTO gateway_copy_ack (id, snapshot_at, beat_at, owners) VALUES (1, $1, clock_timestamp(), $2::uuid[])
      ON CONFLICT (id) DO UPDATE SET snapshot_at = EXCLUDED.snapshot_at, beat_at = EXCLUDED.beat_at, owners = EXCLUDED.owners
      WHERE gateway_copy_ack.snapshot_at <= EXCLUDED.snapshot_at`, [began, [...new Set(rows.map((r) => r.user_id))]]);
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
    async stop() { closed = true; clearTimeout(timer); await running; },
  };
}
