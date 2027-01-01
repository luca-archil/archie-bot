// The outside tools (MCP servers) a person connected, and which of their bots may use each. Keys and sign-ins are
// sealed in the vault; they leave it only for the network rules of the person's own sandbox (forSandbox).
import { randomUUID } from 'node:crypto';
import { holdOwnApp, ownAppsOf } from '@archie/db';
import { notInAddress, toolKey, toolName, ToolError, toolUrl } from './address.js';
import { EVERYDAY, lookUpAt, lookUpHost, lookUpOf } from './everyday.js';
import { appId, ownAppOf } from './own-app.js';
import { PRESETS } from './presets.js';
import { FROM_THE_START, MAX_TOOLS, toolsHere } from './ready.js';
import { safeFetch } from './safe-fetch.js';
import { createSignIn, wayBack } from './sign-in.js';

const PENDING_MS = 10 * 60_000;
// A run lasts up to 10 minutes; its token should outlive it.
const FRESH_MS = 15 * 60_000;

/**
 * @param {object} o
 * @param {{ query: Function }} o.db
 * @param {{ get: Function, set: Function, delete: Function }|null} o.vault
 * @param {string[]} [o.reserved]  names no tool may have, next to the built-in ones (archie's own)
 * @param {(userId: string, tx?: { query: Function }) => Promise<boolean>} [o.open]  who may have tools; without it, nobody. tx: asked in that transaction, so the answer holds until it ends
 * @param {(userId: string) => Promise<void>} [o.apply]  put what's connected now into the person's sandbox
 * @param {object[]} [o.everyday]  archie's own look-ups there are here (everyday.js: offered)
 * @param {{ url: string|null }|null} [o.relay]  archie's own address for tools (the relay; url null: it has none, and no tool works). With it no key and no tool's
 *   address ever goes to a sandbox: a bot reaches a tool only through that address, with a grant for its run
 */
export function createConnections({ db, vault, reserved = [], fetch = safeFetch, now = Date.now, apply = async () => {}, open = async () => false, relay = null, everyday = [] }) {
  const signIn = createSignIn({ fetch, now });
  const pending = new Map(); // state -> a sign-in under way. Lost on a restart: they start again.

  const lookUpUrls = EVERYDAY.map((e) => e.url); // these don't count towards MAX_TOOLS, also one that isn't offered any more
  const { offHere } = toolsHere({ relay, everyday });

  /** A card shows the owner the whole address, and doesn't ask with one that has more to it (relay/approvals.js): such a tool isn't connected, turned on or contacted. */
  const unshown = (url) => !!relay?.url && !!new URL(url).search;
  const EXTRA = ['address_extra', "Leave out the ? and what comes after it in the address. archie can't ask you to approve calls to an address like that."];

  /**
   * At the relay only a yes that was given there counts (bot_connections.with_approval, migration 0048): the page says what it allows.
   * Any other, from before every tool went through it or from a time without it, is off there until the owner turns it on again.
   * These three went through it from the start, and stay as they were. $2: is there a relay. The rows: bc and c.
   */
  const YES = `(NOT $2 OR bc.with_approval OR c.host IN (${FROM_THE_START.map((h) => `'${h}'`).join(', ')}))`;

  function needVault() { if (!vault) throw new ToolError('not_configured', "Tools can't be connected here yet."); }
  async function tool(userId, name) {
    const { rows } = await db.query("SELECT id, name, url, secret_ref FROM connections WHERE user_id = $1 AND provider = 'mcp:' || $2 AND status <> 'revoked'", [userId, toolName(name)]);
    if (!rows[0]) throw new ToolError('not_found', "That tool isn't connected.");
    return rows[0];
  }

  /** One of their bots may use it from its next run; nothing if the bot isn't there any more. had_tools stays, also once it is off again: what it said
   * since then may come from there (packages/db/src/talk.js). A yes given at the relay is kept as one, also over an older yes for the same bot. */
  const turnOn = (q, userId, botId, id) => q.query(`WITH had AS (UPDATE bots SET had_tools = true WHERE id = $2 AND user_id = $1 AND deleted_at IS NULL AND NOT had_tools)
    INSERT INTO bot_connections (user_id, bot_id, connection_id, with_approval) SELECT user_id, id, $3, $4 FROM bots WHERE id = $2 AND user_id = $1 AND deleted_at IS NULL
    ON CONFLICT (bot_id, connection_id) DO UPDATE SET with_approval = true WHERE EXCLUDED.with_approval AND NOT bot_connections.with_approval`, [userId, botId, id, !!relay?.url]);

  /** What a bot does in Discord or Slack itself goes through its own app there: without one that works it isn't turned on. The relay looks again at each call.
   * hold: in a transaction, the app stays as it is until that is over. Before the connection, as bot_tools_set takes them. */
  async function needsItsApp(q, userId, botId, url, { hold = false } = {}) {
    const own = lookUpAt(url);
    if (own?.acts && !(hold ? await holdOwnApp(q, { userId, botId, service: own.acts }) : (await ownAppsOf(q, userId)).get(botId)?.has(own.acts))) throw new ToolError('needs_own_app', `That works only for a bot with its own ${own.label} app. Set that up for this bot first.`);
  }

  /** A connection as it was then: another key, sign-in, address or state is another one (migration 0020). */
  const MARK = (c) => `${c}.id::text || '.' || ${c}.conn_gen`;
  /**
   * What was picked in the chat, if it still is what it was then. was: '' for a well-known tool that wasn't connected, or the mark of the connection that needs them again.
   * No name: one they type in themselves. An id of a bot is one person's, so with somebody else signed in by now it's refused as well.
   * @returns {Promise<{ name?: string, url?: string, key?: boolean, again?: boolean }>}  key: it takes one, or an app of theirs (own-app.js): something to paste first
   */
  async function picked(userId, { name, was, bot }) {
    if (!(await db.query('SELECT 1 FROM bots WHERE user_id = $1 AND id::text = $2 AND deleted_at IS NULL', [userId, String(bot)])).rows.length) throw new ToolError('no_such_bot', "That bot isn't there any more.");
    if (!name) return {};
    const { rows: [t] } = await db.query(`SELECT c.url, c.auth, c.status, ${MARK('c')} AS mark FROM connections c WHERE c.user_id = $1 AND c.provider = 'mcp:' || $2`, [userId, String(name)]);
    const p = PRESETS.find((x) => x.name === name);
    if (was ? t?.mark !== was || t.status !== 'error' : t || !p) throw new ToolError('changed', 'Something changed in the meantime. Try again.');
    return was ? { name, url: t.url, key: t.auth === 'key', again: true } : { name, url: p.url, key: ['key', 'app'].includes(p.how) };
  }

  /** Their own app at a service that takes no other: the one they give now, or the one they signed in with before. */
  async function ownApp(userId, app, { name, url, clientId, clientSecret }) {
    if (clientId || clientSecret) {
      const id = appId(app, clientId);
      const secret = toolKey(clientSecret);
      notInAddress(secret, { name, url });
      return { id, secret };
    }
    const { rows: [had] } = await db.query("SELECT secret_ref FROM connections WHERE user_id = $1 AND provider = 'mcp:' || $2 AND url = $3 AND auth = 'sign_in' AND secret_ref IS NOT NULL AND status <> 'revoked'", [userId, name, url.href]);
    const kept = had && await vault.get(had.secret_ref).then(JSON.parse).catch(() => null); // one that can't be read is asked for again
    if (!kept?.clientId || !kept.clientSecret) throw new ToolError('needs_app', 'That tool needs a client ID and secret you make there first.');
    return { id: kept.clientId, secret: kept.clientSecret };
  }

  /** Only the state is held on to: what it stands for has secrets, and may be dropped before. */
  const forget = (state) => { setTimeout(() => pending.delete(state), PENDING_MS).unref(); };

  /** What they have by a name: its id and vault entry, which is new with each sign-in and never used again. Nothing: no id. What comes of a sign-in
   * can only take the place of what was there when it began, so it never undoes a disconnect or a newer sign-in. */
  const placeOf = (row) => ({ id: row?.id ?? null, ref: row?.secret_ref ?? null });

  /** Room for it, and not clashing. The database has the last word; this is for a clear answer before any sign-in. Returns its place, from this very look. */
  async function check(userId, name, url) {
    const { rows } = await db.query("SELECT id, name, url, host, auth, status, secret_ref FROM connections WHERE user_id = $1 AND provider LIKE 'mcp:%'", [userId]);
    const mine = rows.find((r) => r.name === name);
    if (mine?.status === 'revoked') throw new ToolError('being_removed', 'The tool with that name is still being removed. Try again in a minute.');
    if (mine && (mine.url !== url.href || (lookUpAt(url.href) && !lookUpOf(mine)))) throw new ToolError('name_taken', `You already have a tool called ${name}. Disconnect it first or pick another name.`);
    if (!mine && rows.some((r) => r.host === url.hostname)) throw new ToolError('address_taken', 'You already have a tool at that address.');
    if (!mine && !lookUpUrls.includes(url.href) && rows.filter((r) => !lookUpUrls.includes(r.url)).length >= MAX_TOOLS) throw new ToolError('too_many', `You can connect ${MAX_TOOLS} tools at most.`);
    return placeOf(mine);
  }

  /**
   * Save it under a new vault entry, so a refresh still going on for the old one can't undo it. The person may have been taken off
   * a list, or signed out, while the tool was waited for: asked in the transaction that puts it on record (which takes the place of
   * the tool they had), under the vault's lock, and in the transaction that switches it on.
   */
  async function save(userId, { name, url, auth, secret = null, expiresAt = null, bot = null, was = null, place = null }, claim) {
    let lost; // what may() said, as against a write whose answer never came: that one stays on record
    const may = async (tx) => { try { await claim?.(tx); await onlyIfOpen(userId, tx); } catch (err) { lost = err; throw err; } };
    const ref = secret ? `tools/${userId}/${randomUUID()}` : null;
    await check(userId, name, url);
    // On record before it's in the vault, so deleting the account finds it: FOR SHARE, so either this is there before the
    // account is marked for deletion, or it's refused. Not used until it's active.
    let row;
    try {
      ({ rows: [row] } = await db.transaction(async (tx) => {
        await may(tx);
        const fits = 'connections.url = $3 AND ($3 <> ALL($8::text[]) OR connections.auth = $5)';
        // One picked in the chat to connect again (was), or signed in to again (place), is only ever updated: if it is removed at this very moment, it doesn't come back.
        const only = was || place?.id;
        return tx.query(`WITH c AS (${only ? `UPDATE connections SET auth = $5, secret_ref = $6, status = 'error', expires_at = $7
          FROM (SELECT id AS owner FROM users WHERE id = $1 AND deleting_at IS NULL FOR SHARE) u
          WHERE connections.user_id = u.owner AND connections.provider = 'mcp:' || $2 AND connections.host = $4 AND connections.status <> 'revoked' AND ${fits}
            AND ($9::text IS NULL OR (connections.status = 'error' AND ${MARK('connections')} = $9)) AND ($10::text IS NULL OR (connections.id::text = $10 AND connections.secret_ref IS NOT DISTINCT FROM $11))
          RETURNING connections.id, connections.user_id, connections.secret_ref`
    : `INSERT INTO connections (user_id, provider, name, url, host, auth, secret_ref, status, expires_at)
        SELECT id, 'mcp:' || $2, $2, $3, $4, $5, $6, 'error', $7 FROM users WHERE id = $1 AND deleting_at IS NULL
          AND ($3 = ANY($8::text[]) OR (SELECT count(*) FROM connections WHERE user_id = $1 AND provider LIKE 'mcp:%' AND provider <> 'mcp:' || $2 AND url <> ALL($8::text[])) < ${MAX_TOOLS})
        FOR SHARE OF users
        ON CONFLICT (user_id, provider) DO UPDATE SET auth = EXCLUDED.auth, secret_ref = EXCLUDED.secret_ref, status = 'error', expires_at = EXCLUDED.expires_at
          WHERE $9::text IS NULL AND ${!place} AND ${fits} AND connections.status <> 'revoked' RETURNING id, user_id, secret_ref`}),
        s AS (INSERT INTO connection_secrets (ref, user_id) SELECT secret_ref, user_id FROM c WHERE secret_ref IS NOT NULL)
        SELECT id FROM c`, [userId, name, url.href, url.hostname, auth, ref, expiresAt, lookUpUrls, was, ...(only ? [place?.id ?? null, place?.ref ?? null] : [])]);
      }));
    } catch (err) {
      if (err.code === '23505') throw new ToolError('address_taken', 'You already have a tool at that address.');
      throw err;
    }
    if (!row) throw new ToolError('changed', 'Something changed in the meantime. Try again.');
    let saved;
    try {
      saved = (!ref || await write(ref, secret, may)) && await db.transaction(async (tx) => {
        await may(tx);
        // It was asked before, but its app may be gone since. Then the tool is connected all the same, as its other bots may use it, and not turned on for this one.
        const not = bot && await needsItsApp(tx, userId, bot, url.href, { hold: true }).then(() => null, (err) => { if (err.code !== 'needs_own_app') throw err; return err; });
        const on = await tx.query("UPDATE connections SET status = 'active' WHERE id = $1 AND secret_ref IS NOT DISTINCT FROM $2 AND status = 'error' RETURNING id", [row.id, ref]);
        if (bot && !not && on.rows.length) await turnOn(tx, userId, bot, row.id); // this very connection, or none
        return { ...on, not };
      });
    } catch (err) {
      // Never switched on, so nothing may keep the key.
      if (err === lost && ref) await db.query("UPDATE connections SET secret_ref = NULL WHERE id = $1 AND secret_ref = $2 AND status = 'error'", [row.id, ref]).then(() => sweep(userId)).catch(() => {});
      throw err;
    }
    await sweep(userId);
    if (!saved || !saved.rows.length) throw new ToolError('changed', 'Something changed in the meantime. Try again.');
    if (saved.not) throw saved.not;
    return { name, auth };
  }

  /**
   * Delete the vault entries nothing uses any more. Closed first, so that none is written after it was deleted. They stay
   * on record until the delete worked.
   */
  async function sweep(userId) {
    const { rows } = await db.query(`UPDATE connection_secrets s SET closed = true WHERE user_id = $1
      AND NOT EXISTS (SELECT 1 FROM connections c WHERE c.secret_ref = s.ref AND c.status <> 'revoked') RETURNING ref`, [userId]);
    if (!rows.length) return;
    needVault();
    for (const { ref } of rows) await vault.delete(ref);
    await db.query('DELETE FROM connection_secrets WHERE user_id = $1 AND ref = ANY($2::text[])', [userId, rows.map((r) => r.ref)]);
  }

  /** Only while it's on record and not closed. @returns {Promise<boolean>} written */
  const write = (ref, secret, may) => vault.set(ref, JSON.stringify(secret), {
    allowed: async () => { await may?.(); return (await db.query('SELECT 1 FROM connection_secrets WHERE ref = $1 AND NOT closed', [ref])).rows.length > 0; },
  });

  const renewing = new Map(); // secret_ref -> the renewal under way: a sign-in service may take a refresh token only once
  /** A token that lasts the coming run, or null if the person has to sign in again. */
  function access(row, refresh = true) {
    if (!refresh) return stored(row, false);
    let p = renewing.get(row.secret_ref);
    if (!p) {
      p = stored(row, true).finally(() => renewing.delete(row.secret_ref));
      renewing.set(row.secret_ref, p);
    }
    return p;
  }
  async function stored(row, refresh) {
    const sealed = await vault?.get(row.secret_ref);
    if (!sealed) return null;
    const secret = JSON.parse(sealed);
    if (row.auth !== 'sign_in' || !row.expires_at || new Date(row.expires_at).getTime() - now() > FRESH_MS) return secret.access;
    const left = new Date(row.expires_at).getTime() > now() ? secret.access : null;
    if (!secret.refresh || !refresh) return left;
    let fresh;
    try { fresh = await signIn.refresh(secret); } catch (err) {
      if (err.code !== 'sign_in_over') return left;
      await db.query("UPDATE connections SET status = 'error' WHERE id = $1 AND secret_ref = $2 AND status = 'active'", [row.id, row.secret_ref]);
      return null;
    }
    if (!await write(row.secret_ref, fresh.secret)) return null; // disconnected or signed in again meanwhile
    const kept = await db.query("UPDATE connections SET expires_at = $3 WHERE id = $1 AND secret_ref = $2 AND status = 'active' RETURNING id", [row.id, row.secret_ref, fresh.expiresAt]);
    return kept.rows.length ? fresh.secret.access : null;
  }

  const onlyIfOpen = async (userId, tx) => { if (!await open(userId, tx)) throw new ToolError('not_open', "Connecting your own tools isn't open yet."); };

  return {
    /** May they connect tools? Someone who may not any more can still turn off and disconnect what they have. */
    open,

    picked,

    /** The well-known tools that can be connected here. back: where the app they make there has to send them, for one that needs an app of theirs. */
    presets: (redirectUri) => PRESETS.filter((p) => !offHere(new URL(p.url).hostname))
      .map((p) => (redirectUri && p.how === 'app' ? { ...p, back: wayBack(redirectUri, ownAppOf(new URL(p.url).hostname).issuer) } : p)),

    /** archie's own look-ups, for the page. */
    everyday: () => (relay?.url ? everyday.filter((e) => !e.acts) : []).map(({ name, label, url, about, sends }) => ({ name, label, url, about, sends })),

    /** What a bot can do in a service with its own app there, for the page. Apart from the look-ups, which mostly ask nobody. acts: in which service. */
    acts: () => (relay?.url ? everyday.filter((e) => e.acts) : []).map(({ name, label, url, about, acts }) => ({ name, label, url, about, acts })),

    /** For the page and for /archie: no key, no vault entry. mark: this very connection, for allow(). off: connected, but no bot can use any tool now (as in forSandbox). asks: each call waits for the owner. everyday: archie looks it up itself and no call waits; what it says is what is sent where. acts: a bot does that with its own app, in that service. */
    async list(userId) {
      const { rows } = await db.query(`SELECT c.name, c.url, c.host, c.auth, c.status, ${MARK('c')} AS mark,
          coalesce((SELECT json_agg(b.name ORDER BY b.name) FROM bot_connections bc JOIN bots b ON b.id = bc.bot_id AND b.deleted_at IS NULL WHERE bc.connection_id = c.id AND ${YES}), '[]') AS bots
        FROM connections c WHERE c.user_id = $1 AND c.provider LIKE 'mcp:%' ORDER BY c.name`, [userId, !!relay?.url]);
      return rows.map((r) => ({ name: r.name, url: r.url, auth: r.auth, bots: r.bots, mark: r.mark,
        state: r.status !== 'revoked' && offHere(r.host) ? 'off' : r.status !== 'revoked' && unshown(r.url) ? 'address' : { active: 'ready', error: r.auth === 'sign_in' ? 'sign_in_again' : 'failed', revoked: 'removing' }[r.status],
        ...(relay && !relay.url && { off: true }), ...(lookUpOf(r) && !lookUpOf(r).acts ? { everyday: lookUpOf(r).sends } : relay?.url && { asks: true }), ...(lookUpOf(r)?.acts && { acts: lookUpOf(r).acts }) }));
    },

    /**
     * Connect a tool. With a key it's done at once; without one the tool is asked what it wants. clientId, clientSecret: of an app of theirs (own-app.js), only at an address that takes one. claim: throws once they may not any more;
     * asked again after each wait for the tool, and with a transaction when the tool is switched on in it. bot: the id of one of their bots, which may use it
     * as soon as it is connected. was: what was picked in the chat (picked); it is connected only while that is still so, also after the sign-in.
     * onlyNew: it never takes the place of one they have, whose other bots would then use this key or sign-in as well.
     * @returns {Promise<{ name: string, auth: string } | { signIn: string, state: string }>}  signIn: where to send the person
     */
    async add(userId, { name: n, url: u, key, clientId, clientSecret, bot = null, was = null, onlyNew = false }, { redirectUri, claim }) {
      await onlyIfOpen(userId);
      const pick = bot === null && was === null ? null : await picked(userId, { name: was === null ? '' : n, was, bot });
      needVault();
      const name = toolName(n);
      const url = toolUrl(u, { reserved });
      if (pick?.url && new URL(pick.url).href !== url.href) throw new ToolError('changed', 'Something changed in the meantime. Try again.');
      const own = lookUpAt(url.href); // however it was typed. It takes the place of nothing but itself (check)
      if (!own && lookUpHost(url.hostname)) throw new ToolError('bad_address', "That address can't be used for a tool.");
      if (offHere(url.hostname)) throw new ToolError('not_yet', "That tool can't be connected here yet.");
      if (unshown(url)) throw new ToolError(...EXTRA);
      // A secret given for one service is never taken for a key to another, or the other way round.
      const app = ownAppOf(url.hostname);
      if (app ? url.href !== app.url : clientId || clientSecret) throw new ToolError('bad_address', "That address can't be used for that.");
      if (app && key) throw new ToolError('needs_app', 'That tool takes a client ID and secret, not a key.');
      const place = await check(userId, name, url);
      if (onlyNew && place.id) throw new ToolError('name_taken', `You already have a tool called ${name}. Disconnect it first or pick another name.`);
      const instead = onlyNew ? place : null; // of nothing: one that is connected meanwhile stays as it is
      if (own && bot) await needsItsApp(db, userId, bot, own.url);
      if (own) return save(userId, { name, url, auth: 'none', bot, was, place: instead }, claim); // no server to ask, and it takes no key
      if (key) {
        const access = toolKey(key);
        notInAddress(access, { name, url });
        return save(userId, { name, url, auth: 'key', secret: { access }, bot, was, place: instead }, claim);
      }
      const theirs = app && await ownApp(userId, app, { name, url, clientId, clientSecret });
      const seen = app ? { signIn: app } : await signIn.look(url.href);
      await claim?.();
      if (seen.open) return save(userId, { name, url, auth: 'none', bot, was, place: instead }, claim);
      if (!seen.signIn) throw new ToolError('needs_key', 'That tool needs a key or token. Make one in its settings and connect it with that.');
      const s = await signIn.start(seen.signIn, { redirectUri, app: theirs });
      await claim?.();
      for (const [k, p] of pending) if (p.until < now() || p.userId === userId) pending.delete(k);
      pending.set(s.state, { userId, name, url, bot, was, own: !!app, place, until: now() + PENDING_MS, ...s.pending });
      forget(s.state);
      return { signIn: s.url, state: s.state };
    },

    /** They're back from the tool's sign-in. Only the person who started it, once, within 10 minutes. */
    async finish(userId, { state, code, iss, redirectUri }, { claim } = {}) {
      await onlyIfOpen(userId);
      const p = pending.get(state);
      if (!p || p.userId !== userId || p.until < now() || !code) throw new ToolError('sign_in_expired', 'That sign-in has expired. Start it again.');
      pending.delete(state);
      if (!signIn.from(p, { redirectUri, iss })) throw new ToolError('sign_in_expired', 'That sign-in came back from somewhere else. Start it again.');
      const there = await check(userId, p.name, p.url);
      if (there.id !== p.place.id || there.ref !== p.place.ref) throw new ToolError('changed', 'Something changed in the meantime. Try again.');
      const { secret, expiresAt } = await signIn.finish(p, code).catch((err) => {
        throw p.own && err.app ? new ToolError('app_refused', "That client ID and secret weren't accepted.") : err;
      });
      await claim?.();
      return save(userId, { name: p.name, url: p.url, auth: 'sign_in', secret, expiresAt, bot: p.bot, was: p.was, place: p.place }, claim);
    },

    /** The tool's key, for the relay to add to its own requests. A row as the relay checked it. */
    /** @param {{ refresh?: boolean }} [o] refresh: false never signs in again with a refresh token: what is in hand and still good, or nothing */
    async key(row, { refresh = true } = {}) { return row.auth === 'none' ? null : access(row, refresh); },

    /** Let one of their bots use it, or stop that. mark, botId: what they said yes to (list): nothing is turned on if it is another connection or bot by now. */
    async allow(userId, name, botName, on, { mark = null, botId = null } = {}) {
      const t = await tool(userId, name);
      const { rows: [bot] } = await db.query('SELECT id FROM bots WHERE user_id = $1 AND name = $2 AND deleted_at IS NULL', [userId, botName]);
      if (!bot) throw new ToolError('no_such_bot', "You don't have a bot with that name.");
      if (on) {
        await onlyIfOpen(userId);
        if (lookUpAt(t.url)?.acts && offHere(new URL(t.url).hostname)) throw new ToolError('not_yet', "That tool can't be turned on here yet.");
        if (unshown(t.url)) throw new ToolError(...EXTRA);
        await db.transaction(async (tx) => {
          await needsItsApp(tx, userId, bot.id, t.url, { hold: true });
          const { rows } = await tx.query(`SELECT 1 FROM connections c WHERE c.id = $1 AND c.user_id = $2 AND ($3::text IS NULL OR ${MARK('c')} = $3) FOR SHARE`, [t.id, userId, mark]);
          if (!rows.length || (botId !== null && botId !== bot.id)) throw new ToolError('changed', 'Something changed in the meantime. Try again.');
          await turnOn(tx, userId, bot.id, t.id);
        });
        return;
      }
      await db.query(`WITH off AS (DELETE FROM bot_connections WHERE user_id = $1 AND bot_id = $2 AND connection_id = $3)
        UPDATE connections SET taken_off_at = clock_timestamp() WHERE id = $3 AND user_id = $1`, [userId, bot.id, t.id]);
      await apply(userId); // also if it was off already: the last try may have stopped here
    },

    /** What was turned off is taken out of their sandbox now, as after allow(…, false). For the form in chat, which saves by itself (bot_tools_set). Safe to repeat. */
    catchUp: (userId) => apply(userId),

    /** Its key is gone from the vault at once. The row goes when that worked and the sandbox is known to be without it (settled). */
    async remove(userId, name) {
      const { rows } = await db.query("UPDATE connections SET status = 'revoked', taken_off_at = clock_timestamp() WHERE user_id = $1 AND provider = 'mcp:' || $2 RETURNING id", [userId, toolName(name)]);
      if (!rows[0]) throw new ToolError('not_found', "That tool isn't connected.");
      for (const [k, p] of pending) if (p.userId === userId && p.name === toolName(name)) pending.delete(k); // or it would come back
      await sweep(userId).catch(() => {}); // the vault can fail; the sandbox comes first, and then it's tried again
      await apply(userId);
      await sweep(userId);
    },

    /**
     * For the provisioner, while it holds the person's lock: the network rules and what to mount for each bot, with
     * tokens that last a run. Only tools some bot may use.
     * @returns {Promise<{ rules: { host: string, headers: Record<string, string>|null }[], bots: Record<string, { name: string, url: string }[]>,
     *   failed: Record<string, { name: string, why: string }[]>, idle: { name: string, bots: string[], why: string|null }[], could?: Record<string, string[]>, gone: string[], taken: string[][], any: boolean, may?: boolean, relay: boolean }>}  relay: the tools are at the relay and need a grant (bots then also has each connectionId). any: they have tools, used or not. may: they can connect some. failed: tools a bot can't use, and why (WHY in provision/tool-trouble.js); idle: every tool, the bots that may use it, and why none can; gone, taken: for settled()
     */
    async forSandbox(userId) {
      const { rows } = await db.query(`SELECT c.id, c.name, c.url, c.host, c.auth, c.secret_ref, c.status, c.expires_at, c.taken_off_at::text AS taken,
          array(SELECT b.id::text FROM bot_connections bc JOIN bots b ON b.id = bc.bot_id AND b.deleted_at IS NULL WHERE bc.connection_id = c.id AND ${YES}) AS bots
        FROM connections c WHERE c.user_id = $1 AND c.provider LIKE 'mcp:%' ORDER BY c.name`, [userId, !!relay?.url]);
      const out = { any: rows.length > 0, ...(relay ? { relay: true } : {}), rules: [], bots: {}, failed: {}, idle: [], gone: rows.filter((r) => r.status === 'revoked').map((r) => r.id), taken: rows.filter((r) => r.taken).map((r) => [r.id, r.taken]) };
      if (!await open(userId)) return out; // no keys, no tools; what's there is taken away
      out.may = true;
      if (relay?.url && everyday.some((e) => e.acts)) { // what a bot could do with its own app, once its owner turns it on
        for (const [bot, services] of await ownAppsOf(db, userId)) {
          const could = everyday.filter((e) => services.has(e.acts) && !rows.some((r) => lookUpOf(r) === e && r.bots.includes(bot))).map((e) => e.label);
          if (could.length) (out.could ??= {})[bot] = could;
        }
      }
      for (const r of rows) {
        if (r.status === 'revoked') continue;
        const why = relay && !relay.url ? 'off' : offHere(r.host) ? 'approvals' : unshown(r.url) ? 'address'
          : r.status === 'active' ? null : r.auth === 'sign_in' ? 'sign_in' : 'unfinished';
        out.idle.push({ name: r.name, bots: r.bots, why });
        if (!r.bots.length) continue;
        toolUrl(r.url, { reserved }); // once more: the rules decide where a key can go
        if (relay) { // no key is even read here
          const ok = !why;
          for (const b of r.bots) ((ok ? out.bots : out.failed)[b] ??= []).push(ok ? { name: r.name, url: relay.url, connectionId: r.id } : { name: r.name, why });
          if (ok && !out.rules.length) out.rules.push({ host: new URL(relay.url).hostname, headers: null });
          continue;
        }
        if (offHere(r.host)) { // its key isn't read, and goes nowhere
          for (const b of r.bots) (out.failed[b] ??= []).push({ name: r.name, why });
          continue;
        }
        // A key the vault can't give back (damaged entry, wrong key, unreadable file) is that one tool failing for its
        // bots, which then see it as needing the person. It never fails the setup of the person's other tools or bots.
        const token = r.status === 'active' && r.auth !== 'none' ? await access(r).catch((err) => {
          console.error(`tools: the key of connection ${r.id} can't be read (${err?.code ?? err?.name ?? 'error'})`);
          return null;
        }) : null;
        const ok = r.status === 'active' && (r.auth === 'none' || token);
        if (ok) out.rules.push({ host: r.host, headers: token ? { authorization: `Bearer ${token}` } : null });
        for (const b of r.bots) ((ok ? out.bots : out.failed)[b] ??= []).push(ok ? { name: r.name, url: r.url } : { name: r.name, why: why ?? (r.auth === 'sign_in' ? 'sign_in' : 'key') });
      }
      return out;
    },

    /** At the relay, and it has no address: nobody has tools, and what direct ones left in a sandbox is to be taken out (ARCHIE_RELAY=clean). */
    clearing: !!relay && !relay.url,

    /** May a sandbox of theirs hold a tool itself, key and all? Not with the relay, which asks again at every call. */
    async direct(userId) {
      return !relay && (await db.query("SELECT 1 FROM connections WHERE user_id = $1 AND provider LIKE 'mcp:%' LIMIT 1", [userId])).rows.length > 0;
    },

    /** Was a tool taken away that may still be in their sandbox? */
    async pending(userId) {
      return (await db.query('SELECT 1 FROM connections WHERE user_id = $1 AND taken_off_at IS NOT NULL LIMIT 1', [userId])).rows.length > 0;
    },

    /** The sandbox is known to be without these. They go once their keys are gone too: until then it can be tried again. */
    async settled(userId, { gone, taken }) {
      // Not if it was taken away once more since forSandbox looked.
      for (const [id, at] of taken) await db.query('UPDATE connections SET taken_off_at = NULL WHERE user_id = $1 AND id = $2 AND taken_off_at = $3::timestamptz', [userId, id, at]);
      const clear = await sweep(userId).then(() => true, () => false);
      if (gone.length && clear) await db.query("DELETE FROM connections WHERE user_id = $1 AND id = ANY($2::uuid[]) AND status = 'revoked'", [userId, gone]);
    },
  };
}
