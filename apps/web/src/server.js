import { dbError } from '@archie/db';
// archie web: the page where a person connects their chat account, signs in to Claude on their own machine and makes
// a first bot.
//
// The terminal: bytes go between the person's browser and their sandbox and are not read, kept or logged here. Log
// lines are fixed words, a user id and an error's class, never a message, a body, a URL or a header.
import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { SIGN_IN_SURFACES } from '@archie/core';
import { createMemoryStore } from '@archie/memory';
import { FILES_BODY_MAX, LINE_MAX, unpack } from './api/chat.js';
import { API } from './api/index.js';
import { accountPlace, addAccount, closeSession, closeSessions, disconnectAccount, dropOffer, findSession, isInvited, linkOf, moveAccount, nameAccount, offerAccount, offeredAccount, openSession, redeemLink, renewSession, startSignIn, takeState, SESSION_TTL_MS, STATE_TTL_MS } from './access.js';
import { movePhone, phoneOf, signInName } from './phone.js';
import { createAccounts } from './accounts.js';
import { ToolError } from '@archie/connectors';
import { drawnAvatar } from './drawn.js';
import { createHookIn } from './hook-in.js';
import { Refused } from './onboarding.js';
import { FILE_BODY_MAX } from './moving.js';

const SESSION = '__Host-archie_session';
const STATE = '__Host-archie_state';
const PEOPLE_STATE = '__Host-archie_people_state'; // that sign-in's own, so that neither ends the other in the same browser
const OWNER_STATE = '__Host-archie_owner_state'; // and the owner's sign-in without a link
const ACCOUNT_STATE = '__Host-archie_account_state'; // and one with a chat account of somebody who is signed in
const ADDING = '__Host-archie_adding'; // an account that waits for the person's yes: <secret>.<its name in the question>.<and in the lists>
const PEOPLE = '__Host-archie_people'; // the owner's sign-in for one change of who may use archie
const BODY_MAX = 16 * 1024;
const TEXTS_BODY_MAX = 32 * 1024; // a bot's texts, each as long as it may be, in a script whose letters take three bytes
const UPLOADS_AT_ONCE = 2;
const AVATAR_BODY_MAX = 1536 * 1024; // a 1 MB picture as base64, plus its envelope
const FRAME_MAX = 16 * 1024;
const TYPED_MAX = 256 * 1024; // far more than a sign-in needs
const PRINTED_MAX = 4 * 1024 * 1024;
const RECHECK_MS = 20_000; // how soon a terminal notices that its session was ended by another server
const BEHIND_MAX = 1024 * 1024; // a browser that stops reading

const own = (f) => new URL(`../public/${f}`, import.meta.url);
const dep = (f) => import.meta.resolve(f);
const JS = 'text/javascript; charset=utf-8';
const CSS = 'text/css; charset=utf-8';
const FILES = new Map(Object.entries({
  '/': [own('index.html'), 'text/html; charset=utf-8'],
  '/how-to': [own('how-to.html'), 'text/html; charset=utf-8'], // the same for everybody, so without a sign-in, like the page itself
  '/app.js': [own('app.js'), JS],
  '/figures.js': [own('figures.js'), JS],
  '/move.js': [own('move.js'), JS],
  '/personalities.js': [own('personalities.js'), JS],
  '/chat.js': [own('chat.js'), JS],
  '/search.js': [own('search.js'), JS],
  '/feed.js': [own('feed.js'), JS],
  '/share.js': [own('share.js'), JS],
  '/phone.js': [own('phone.js'), JS],
  '/push.js': [own('push.js'), JS],
  '/links.js': [own('links.js'), JS],
  '/drop.js': [own('drop.js'), JS],
  '/style.css': [own('style.css'), CSS],
  '/chat.css': [own('chat.css'), CSS],
  '/manifest.webmanifest': [own('manifest.webmanifest'), 'application/manifest+json'],
  '/font.woff2': [dep('@fontsource-variable/bricolage-grotesque/files/bricolage-grotesque-latin-wght-normal.woff2'), 'font/woff2'],
  '/xterm.js': [dep('@xterm/xterm/lib/xterm.mjs'), JS],
  '/xterm-fit.js': [dep('@xterm/addon-fit/lib/addon-fit.mjs'), JS],
  '/xterm-links.js': [dep('@xterm/addon-web-links/lib/addon-web-links.mjs'), JS],
  '/xterm.css': [dep('@xterm/xterm/css/xterm.css'), CSS],
}).map(([p, [url, type]]) => [p, { type, body: readFileSync(fileURLToPath(url)) }]));
FILES.set('/icon.png', { type: 'image/png', body: drawnAvatar('computer', 'coral') }); // on a phone's home screen and on the browser tab

const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const cookie = (name, value, ms) => `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(ms / 1000)}`;
const offerIn = (req) => {
  const [secret, ...names] = (cookies(req)[ADDING] ?? '').split('.');
  const [name, called] = [0, 1].map((i) => Buffer.from(names[i] ?? '', 'base64url').toString('utf8'));
  return { secret, name, called };
};
const offerCookie = ({ secret, name, called }) => cookie(ADDING, [secret, ...[name, called].map((s) => Buffer.from(s).toString('base64url'))].join('.'), STATE_TTL_MS);
function cookies(req) {
  const out = {};
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

/**
 * @param {{ db: object, origin: string, oauth: object, onboarding: object, allowed?: (who: { surface: string, externalUserId: string }) => boolean, api?: Record<string, import('@archie/core').ApiHandler>, log?: (event: string, fields?: Record<string, string>) => void, recheckMs?: number }} o
 *   allowed: allowList() in packages/core; without it, nobody. people: createPeopleChange(db); without it, the list can't be changed here. owner: createOwnerSignIn(db); without it, signing in takes a link.
 *   slackTeam: the Slack workspace archie is in. phoneKey: the public half of the key notifications are signed with; without it there are none
 */
const RELAY_AT_ONCE = 32;
const RELAY_BODY_MS = 10_000;
const RELAY_STREAM = { afterMs: 10_000, everyMs: 15_000 };

export function createWeb({ db, origin, oauth, onboarding, connections = null, discordApps = null, slackApps = null, ownChannels = null, ownRules = null, relay = null, people = null, owner = null, slackTeam = null, pageChat = false, hooks = null, events = false, phoneKey = null, allowed = () => false, api = API, log = () => {}, recheckMs = RECHECK_MS, relayStream = RELAY_STREAM }) {
  const accounts = createAccounts(db, { slackTeam, people: !!people });
  const hookIn = createHookIn({ hooks });
  let uploads = 0; // messages with files being read or written down
  let relaying = 0; // relay requests being read or answered
  const terminals = new Set(); // every terminal connection, from its upgrade on: { session, end }
  const headers = {
    'content-security-policy': `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; font-src 'self'; manifest-src 'self'; worker-src 'self'; connect-src 'self' ${origin.replace(/^http/, 'ws')}; `
      + "base-uri 'none'; form-action 'none'; frame-ancestors 'none'", // xterm adds its own <style>
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'cross-origin-opener-policy': 'same-origin',
    'cache-control': 'no-store',
    ...(origin.startsWith('https:') ? { 'strict-transport-security': 'max-age=31536000' } : {}),
  };
  const send = (res, status, body, more = {}) => {
    res.writeHead(status, { ...headers, 'content-type': 'application/json', ...more });
    res.end(JSON.stringify(body));
  };
  /** The session with this id, while it lasts, its owner is on the list, and so is the chat account they signed in with. */
  const live = async (id, tx = null) => {
    const session = await findSession(tx ?? db, id, { hold: !!tx });
    if (!session) return null;
    if ((!session.by || await allowed(session.by, tx ?? db)) && await isInvited(tx ?? db, session.user, allowed)) return tx ? findSession(tx, id) : session; // in a transaction the list may have made this wait: as it is now
    if (!tx) await closeSession(db, id); // for good, also if they are let in again. In a transaction the next look does it
    return null;
  };
  const sessionOf = (req) => live(cookies(req)[SESSION]);
  /**
   * Throws once that session, or its owner's place on the list, is over. For work that waited: a slow body, another service, room for a machine.
   * tx: in the transaction that makes something count. A sign-out or a change of the list then comes before it, or after all of it.
   */
  const still = async (id, tx) => { const session = await live(id, tx); if (!session) throw new Refused('signed_out'); return session; };
  /** Whose archie this is: only they can chat on the page (api/chat.js). */
  const ownsArchie = async (user) => (await db.query("SELECT 1 FROM people_owner('') WHERE id = $1", [user])).rows.length > 0;
  const userOf = async (req) => (await sessionOf(req))?.user ?? null;

  async function read(req, max, tooBig) {
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > max) throw new Refused(tooBig);
      chunks.push(c);
    }
    return Buffer.concat(chunks);
  }
  async function json(req, max = BODY_MAX, tooBig = 'bad_request') {
    if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) throw new Refused('bad_request');
    const bytes = await read(req, max, tooBig);
    let body = null;
    try { body = JSON.parse(bytes.toString('utf8')); } catch { /* refused below; the error would quote it */ }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Refused('bad_request');
    return body;
  }

  /** A chat message with files: read for nobody but the owner, and only a few at once, because it is held in memory until use() is done with it. */
  async function withFiles(req, user, use) {
    if (!pageChat) throw new Refused('chat_off');
    if (!await ownsArchie(user)) throw new Refused('owner_only');
    if (uploads >= UPLOADS_AT_ONCE) throw new Refused('files_waiting');
    uploads += 1;
    try {
      const body = unpack(await read(req, FILES_BODY_MAX, 'files_too_big'));
      if (!body) throw new Refused('bad_request');
      return await use(body);
    } finally { uploads -= 1; }
  }

  /** A visit makes the sign-in last another 30 days, in the browser too. */
  const visited = async (res, session) => { if (await renewSession(db, session)) res.setHeader('set-cookie', cookie(SESSION, session.id, SESSION_TTL_MS)); };
  const end = async (id) => { await closeSession(db, id); for (const t of terminals) if (t.session === id) t.end(); };

  /** Back from Slack or Discord. Every way it can go wrong ends on the page with a fixed code. */
  async function callback(req, res, url) {
    const state = url.searchParams.get('state');
    const change = people?.surfaceOf(state); // a sign-in for one change of the list: it opens no session
    const own = owner?.surfaceOf(state); // the owner's, without a link
    const mine = accounts.surfaceOf(state); // one with a chat account of whoever is signed in here
    const begun = change ? PEOPLE_STATE : own ? OWNER_STATE : mine ? ACCOUNT_STATE : STATE;
    // The browser that comes back must be the one that started. If not, a sign-in this one did start is left as it is.
    const ours = !!state && same(cookies(req)[begun], state);
    const back = (code, set = [], next = '/') => {
      res.writeHead(303, { ...headers, location: code ? `/?problem=${code}` : next, 'set-cookie': [...(ours ? [cookie(begun, '', 0)] : []), ...set] });
      res.end();
    };
    if (!ours) return back(own || mine ? 'sign_in_over' : 'start_again');
    const link = change || own || mine ? { surface: change ?? own ?? mine } : await takeState(db, state);
    if (!link) return back('link_expired');
    const code = url.searchParams.get('code');
    if (!code) return back(own || mine ? 'sign_in_cancelled' : 'cancelled');
    let who;
    try {
      who = await oauth.identify(link.surface, code);
    } catch (err) {
      log('identify failed', { surface: link.surface, ...dbError(err) });
      return back(own || mine ? 'sign_in_failed' : 'provider_failed');
    }
    // Discord's username, and the name Slack shows: a display name on Discord can be anyone's.
    const called = link.surface === 'discord' ? who.account : who.name;
    const account = { surface: link.surface, workspaceId: who.workspaceId, externalUserId: who.externalUserId };
    await nameAccount(db, account, called);
    if (change) {
      const { proof, problem } = await people.signed(state, change, who);
      return proof ? back(null, [cookie(PEOPLE, proof, STATE_TTL_MS)], '/#people') : back(problem);
    }
    const had = await sessionOf(req);
    /** This browser is this person's from now on. Its earlier sign-in ends: nobody could end that one any more. */
    const signIn = async (user, by, next, withoutLink = false) => {
      const session = await openSession(db, user, by, { withoutLink });
      if (!session) return null;
      if (had?.user === user) await movePhone(db, user, had.id, session);
      if (had) await end(had.id);
      log('signed in', { user });
      return () => back(null, [cookie(SESSION, session, SESSION_TTL_MS)], next);
    };
    /** Ask the person signed in here whether this account is to join theirs. from: the link it came with, or the account alone. */
    const offer = async (from, place) => {
      if (!had.fresh) return back('sign_in_again'); // a link stays good
      if (place === 'apart') {
        const can = await moveAccount(db, had.id, account);
        if (can !== 'can') return back(can === 'owner_account' ? 'owner_archie' : 'separate_account');
      }
      return back(null, [offerCookie(await offerAccount(db, from, had.id, who.account, called))], '/#add');
    };
    if (own) {
      const user = await owner.signed(own, who);
      if (!user || !await allowed(account)) return back('owner_only');
      return (await signIn(user, account, '/', true) ?? (() => back('owner_only')))();
    }
    if (mine) {
      if (!had) return back('signed_out');
      if (!accounts.reachable(mine, who)) return back('other_workspace');
      const place = await accountPlace(db, account, had.user);
      if (place === 'other') return back('other_account');
      if (place !== 'mine') return people || await allowed(account) ? offer(account, place) : back('not_invited');
      if (!await allowed(account)) return back('not_invited');
      return (await signIn(had.user, account, '/#accounts', had.withoutLink) ?? (() => back('signed_out')))();
    }
    // The link is for one account. Anyone else who gets hold of it stops here, and it stays usable for its owner.
    if (who.externalUserId !== link.externalUserId || who.workspaceId !== link.workspaceId) return back('wrong_account');
    if (!await allowed(link)) return back('not_invited');
    // Signed in here already: an account that isn't theirs can join that archie, but only once the person says so.
    const place = !link.accountSettings && had && await accountPlace(db, link, had.user);
    if (place === 'new' || place === 'apart') return offer(link, place);
    const user = await redeemLink(db, link, who.name);
    if (!user) return back('link_expired');
    await nameAccount(db, account, called); // it may be only now that there is one
    // The page may have kept what to do next with this very sign-in: the state tells it that this is the one. It is used up by now.
    return (await signIn(user, link, link.accountSettings ? '/#account' : `/#in=${state}`) ?? (() => back('link_expired')))();
  }

  /** Back from a tool's own sign-in. It only counts for the signed-in person who started it. */
  async function toolCallback(req, res, url) {
    const back = (code) => { res.writeHead(303, { ...headers, location: code ? `/?problem=${code}` : '/#tools' }); res.end(); };
    const id = cookies(req)[SESSION];
    const user = await userOf(req);
    if (!user) return back('signed_out');
    const [state, code, iss] = ['state', 'code', 'iss'].map((k) => url.searchParams.get(k));
    if (!code) return back('cancelled');
    try {
      await connections.finish(user, { state, code, iss, redirectUri: `${origin}${url.pathname}` }, { claim: (tx) => still(id, tx) });
    } catch (err) {
      if (err instanceof Refused) return back(err.code);
      if (!(err instanceof ToolError)) log('tool sign-in failed', dbError(err));
      return back(err instanceof ToolError ? err.code : 'failed');
    }
    log('tool connected', { user });
    return back(null);
  }

  async function handle(req, res) {
    const url = URL.canParse(req.url ?? '', origin) ? new URL(req.url, origin) : null;
    if (!url) return send(res, 400, { error: 'bad_request' });
    const at = `${req.method} ${url.pathname}`;
    if (at === 'GET /healthz') return send(res, 200, { ok: true, service: 'web' });
    // A bot's picture, for Slack and Discord to fetch: no sign-in, so it answers with nothing but the image. The name is
    // random and new with each picture; one that isn't there, and one of a deleted bot, are the same answer.
    const picture = req.method === 'GET' && /^\/avatar\/([a-f0-9]{32})\.png$/.exec(url.pathname);
    if (picture) {
      const { rows: [row] } = await db.query('SELECT avatar_png FROM bots WHERE avatar_id = $1 AND deleted_at IS NULL', [picture[1]]);
      if (!row) return send(res, 404, { error: 'not_found' });
      res.writeHead(200, { ...headers, 'content-type': 'image/png', 'content-length': row.avatar_png.length, 'cache-control': 'public, max-age=3600' });
      return res.end(row.avatar_png);
    }
    if (url.pathname.startsWith('/hook/')) { // another service, without a session. Closed after a no: what it still sends isn't read
      const [status, error] = await hookIn(req, url.pathname) ?? [];
      if (!status) return res.destroy();
      return send(res, status, error ? { error } : { ok: true }, error ? { connection: 'close' } : {});
    }
    const file = req.method === 'GET' && FILES.get(url.pathname);
    if (file) {
      res.writeHead(200, { ...headers, 'content-type': file.type });
      return res.end(file.body);
    }
    if (at === 'GET /auth/callback') return callback(req, res, url);
    if (/^GET \/tools\/callback\/[\w-]{22}$/.test(at)) return toolCallback(req, res, url);
    if (at === 'GET /api/state') {
      const session = await sessionOf(req);
      if (!session) return send(res, 401, { error: 'signed_out' });
      await visited(res, session);
      // In one answer, so that the page can't show one person's facts with another's account.
      return send(res, 200, { ...await onboarding.state(session.user), memory: await createMemoryStore(db).list(session.user),
        accounts: { ...await accounts.waysIn(session.user, SIGN_IN_SURFACES.filter((s) => oauth.configured?.(s))), kept: await accounts.recorded(session.user),
          here: session.by && `${session.by.surface}:${session.by.externalUserId}`, fresh: session.fresh }, chat: pageChat && await ownsArchie(session.user), links: !!hooks, events,
        phone: phoneKey && { key: phoneKey, id: null, endpoint: null, ...await phoneOf(db, session.id), as: signInName(session.id) } });
    }
    if (at === 'GET /api/phone') { // push.js, before it shows one: is it for who is signed in here now? This is no visit
      const session = await sessionOf(req);
      return send(res, 200, { id: session && ((await phoneOf(db, session.id))?.id ?? null) });
    }
    if (at === 'GET /api/sign-in') return send(res, 200, { with: owner ? SIGN_IN_SURFACES.filter(oauth.configured) : [] });
    if (at === 'GET /api/adding') {
      const session = await sessionOf(req);
      if (!session) return send(res, 401, { error: 'signed_out' });
      const offer = offerIn(req);
      const account = await offeredAccount(db, session.id, offer);
      if (!account) return send(res, 409, { error: 'offer_over' });
      return send(res, 200, { id: account.id, surface: account.surface, name: offer.name, move: await accountPlace(db, account, session.user) === 'apart' });
    }
    if (people && at === 'GET /api/people') {
      const asked = await people.shown(cookies(req)[PEOPLE]);
      return asked ? send(res, 200, asked) : send(res, 409, { error: 'link_expired' });
    }
    if (req.method !== 'POST') return send(res, 404, { error: 'not_found' });
    // The tool relay: from a bot's sandbox, with a grant and no cookie. Everything else about the request is the relay's to check.
    if (at === 'POST /relay/v1') {
      if (!relay) return send(res, 404, { error: 'not_found' });
      const auth = /^Bearer ([\w-]{43})$/.exec(req.headers.authorization ?? '');
      // Nothing is read from someone without a live grant, and only a few at once from those who have one.
      if (!auth || !await relay.admit(auth[1])) { res.writeHead(401, { ...headers, connection: 'close', 'content-type': 'application/json' }); return res.end('{"error":"no"}'); }
      if (!/^application\/json(;|$)/i.test(req.headers['content-type'] ?? '')) return send(res, 415, { error: 'bad_request' });
      if (relaying >= RELAY_AT_ONCE) return send(res, 429, { error: 'busy' });
      relaying += 1;
      let left = false;
      res.on('close', () => { left = !res.writableFinished; });
      try {
        const parts = [];
        let size = 0;
        const stop = setTimeout(() => req.destroy(), RELAY_BODY_MS);
        try {
          for await (const chunk of req) {
            size += chunk.length;
            if (size > 256 * 1024) { req.destroy(); return undefined; }
            parts.push(chunk);
          }
        } finally { clearTimeout(stop); }
        let body;
        try { body = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)); } catch { return send(res, 400, { error: 'bad_request' }); }
        // Gone is the client leaving before it was answered. (req.destroyed is true as soon as the body is read, so it says nothing.)
        // An answer can wait minutes for the person (a card). Past a few seconds the reply becomes an event stream with a comment
        // line now and then, so nothing between here and the sandbox takes the quiet for a dead connection. A stream has no status
        // any more: an ended grant is told as an error in the stream.
        let streaming = false;
        let beat = null;
        const begin = setTimeout(() => {
          streaming = true;
          res.writeHead(200, { ...headers, 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
          res.write(': waiting\n\n');
          beat = setInterval(() => res.write(': keepalive\n\n'), relayStream.everyMs);
        }, relayStream.afterMs);
        let out;
        try { out = await relay.handle({ token: auth[1], body, gone: () => left }); } finally { clearTimeout(begin); clearInterval(beat); }
        if (streaming) {
          if (!out.json?.jsonrpc) log('relay', { stream: 'ended', status: String(out.status) }); // the stream has no status to carry it
          const json = out.json?.jsonrpc ? out.json : { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'ended' } };
          if (out.status === 202) return res.end();
          return res.end(`event: message\ndata: ${JSON.stringify(json)}\n\n`);
        }
        if (!out.json) { res.writeHead(out.status, headers); return res.end(); }
        return send(res, out.status, out.json);
      } finally { relaying -= 1; }
    }
    if (req.headers.origin !== origin) return send(res, 403, { error: 'bad_request' });
    if (at === 'POST /api/connect') {
      const { token, tool } = await json(req);
      const user = tool === true ? await userOf(req) : null; // a link to one tool: whoever is signed in to that archie already goes straight on
      const here = user && await linkOf(db, token, user);
      if (here) return send(res, 200, { here: true, surface: here });
      const started = await startSignIn(db, token);
      if (!started) throw new Refused('link_expired');
      if (!oauth.configured(started.surface)) throw new Refused('not_configured');
      return send(res, 200, { url: oauth.authorizeUrl(started.surface, started), surface: started.surface }, { 'set-cookie': cookie(STATE, started.state, STATE_TTL_MS) });
    }
    if (owner && at === 'POST /api/sign-in') {
      const { surface } = await json(req);
      if (!SIGN_IN_SURFACES.includes(surface)) throw new Refused('bad_request');
      if (!oauth.configured(surface)) throw new Refused('not_configured');
      const started = owner.start(surface);
      return send(res, 200, { url: oauth.authorizeUrl(surface, started) }, { 'set-cookie': cookie(OWNER_STATE, started.state, STATE_TTL_MS) });
    }
    if (people && at === 'POST /api/people/start') {
      const { proposal } = await json(req);
      const here = await sessionOf(req);
      if (here) await visited(res, here);
      const list = here && await people.look(proposal, here.user);
      if (list) return send(res, 200, { list });
      if (here?.fresh && here.by) {
        const { rows: [by] } = await db.query('SELECT surface, workspace_id AS "workspaceId", external_user_id AS "externalUserId" FROM identities WHERE (user_id, surface, external_user_id) = ($1, $2, $3)', [here.user, here.by.surface, here.by.externalUserId]);
        const proof = by && await people.signedIn(proposal, by, here.id);
        if (proof) return send(res, 200, { ready: true }, { 'set-cookie': cookie(PEOPLE, proof, STATE_TTL_MS) });
      }
      const started = await people.start(proposal);
      if (!started) throw new Refused('link_expired');
      if (!oauth.configured(started.surface)) throw new Refused('not_configured');
      return send(res, 200, { url: oauth.authorizeUrl(started.surface, started) }, { 'set-cookie': cookie(PEOPLE_STATE, started.state, STATE_TTL_MS) });
    }
    if (people && at === 'POST /api/people') {
      if (!await people.confirm(cookies(req)[PEOPLE], (await json(req)).id)) throw new Refused('link_expired');
      log('people changed');
      return send(res, 200, { ok: true }, { 'set-cookie': cookie(PEOPLE, '', 0) });
    }
    const id = cookies(req)[SESSION];
    const now = await sessionOf(req);
    if (!now) return send(res, 401, { error: 'signed_out' });
    const { user } = now;
    await visited(res, now);
    if (at === 'POST /api/logout') {
      await end(id);
      return send(res, 200, { ok: true }, { 'set-cookie': cookie(SESSION, '', 0) });
    }
    if (at === 'POST /api/logout/everywhere') { // for a phone that is lost
      await closeSessions(db, user);
      for (const t of terminals) if (t.user === user) t.end();
      log('signed out everywhere', { user });
      return send(res, 200, { ok: true }, { 'set-cookie': cookie(SESSION, '', 0) });
    }
    if (at === 'POST /api/accounts/start') {
      const { surface } = await json(req);
      if (!SIGN_IN_SURFACES.includes(surface)) throw new Refused('bad_request');
      if (!oauth.configured(surface)) throw new Refused('not_configured');
      // With an account they have it only says again who they are. Another one lasts longer than this browser's session, so an old one can't add it.
      if (!(await still(id)).fresh && (await accounts.waysIn(user, [surface])).add.length) throw new Refused('sign_in_again');
      const started = accounts.start(surface);
      return send(res, 200, { url: oauth.authorizeUrl(surface, started) }, { 'set-cookie': cookie(ACCOUNT_STATE, started.state, STATE_TTL_MS) });
    }
    if (at === 'POST /api/accounts/disconnect') {
      const account = await json(req);
      if (![account.surface, account.workspaceId, account.id].every((v) => typeof v === 'string' && !v.includes('\0'))) throw new Refused('bad_request');
      await still(id);
      const result = await db.transaction(async (tx) => {
        const session = await findSession(tx, id, { hold: true });
        if (!session) throw new Refused('signed_out');
        if (!session.fresh) throw new Refused('sign_in_again');
        // The routine takes the list's lock whole, so nothing here may have a share of it before. Whoever was taken off the list has no session by now.
        return disconnectAccount(tx, id, account);
      });
      if (result !== 'done') throw new Refused(result === 'over' ? 'account_gone' : result);
      log('account disconnected', { user });
      const stays = !!await live(id); // not when it is the account this browser signed in with
      if (!stays) for (const t of terminals) if (t.session === id) t.end();
      return send(res, 200, { ok: true, signedOut: !stays }, stays ? {} : { 'set-cookie': cookie(SESSION, '', 0) });
    }
    if (at === 'POST /api/adding') {
      const { add, id: shown, move = false } = await json(req);
      await still(id);
      if (typeof add !== 'boolean' || typeof shown !== 'string') throw new Refused('bad_request');
      // One transaction, so that nobody is signed out or taken off the list between the last look and the account being added.
      await db.transaction(async (tx) => {
        // Another login lasts longer than this browser's session, so an old one can't add it: the phone may be somebody else's by now.
        const session = add && await findSession(tx, id, { hold: true });
        if (add && !session) throw new Refused('signed_out');
        if (add && !session.fresh) throw new Refused('sign_in_again');
        const account = await offeredAccount(tx, id, offerIn(req));
        // Another tab may have put another account here since the page asked.
        if (!account || shown !== account.id) throw new Refused('offer_over');
        const { called } = offerIn(req);
        // Its own empty archie goes with it, which the page has said. account_move takes the list's lock whole, so it comes before allowed has a share of it.
        const moves = add && await accountPlace(tx, account, user) === 'apart';
        if (moves !== (add && move === true)) throw new Refused('offer_over');
        const moved = moves && await moveAccount(tx, id, account, { go: true, name: called });
        if (moves && moved !== 'done') throw new Refused(moved === 'sign_in_again' ? moved : 'separate_account');
        if (add && !(await still(id, tx)).fresh) throw new Refused('sign_in_again');
        // On the list in the database a person is let in with all their accounts. The one in the settings knows single accounts.
        if (add && !people && !await allowed(account, tx)) throw new Refused('not_invited');
        if (!await (add && !moves ? addAccount(tx, id, account.id, called) : dropOffer(tx, account.id))) throw new Refused('offer_over');
      });
      if (add) log('account added', { user });
      return send(res, 200, { ok: true }, { 'set-cookie': cookie(ADDING, '', 0) });
    }
    const run = Object.hasOwn(api, at) && api[at];
    if (!run) return send(res, 404, { error: 'not_found' });
    const claim = (tx) => still(id, tx);
    const answer = async (body) => {
      await claim(); // the body can take its time
      return run({ id: user }, body, { db, onboarding, connections, discordApps, slackApps, ownChannels, ownRules, origin, claim, pageChat, phoneKey, allowed, hooks: !!hooks });
    };
    if (at === 'POST /api/chat/send' && req.headers['content-type'] === 'application/octet-stream') return send(res, 200, await withFiles(req, user, answer));
    const body = at === 'POST /api/bots/avatar' ? await json(req, AVATAR_BODY_MAX, 'image_too_big') : at === 'POST /api/bots/import' ? await json(req, FILE_BODY_MAX, 'bad_file') : await json(req, ['POST /api/bots', 'POST /api/bots/persona'].includes(at) ? TEXTS_BODY_MAX : at === 'POST /api/chat/send' ? LINE_MAX : BODY_MAX);
    return send(res, 200, await answer(body));
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      if (res.headersSent) { res.destroy(); return; }
      if (err instanceof Refused) send(res, { bad_request: 400, signed_out: 401 }[err.code] ?? 409, { error: err.code }, { connection: 'close' });
      else {
        log('request failed', dbError(err));
        send(res, 500, { error: 'failed' }, { connection: 'close' });
      }
    });
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: FRAME_MAX, perMessageDeflate: false });
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    const refuse = (status) => socket.end(`HTTP/1.1 ${status}\r\nconnection: close\r\n\r\n`);
    // A browser sends cookies with a websocket from any site, so the origin decides.
    if (req.url !== '/api/terminal' || req.headers.origin !== origin) { refuse('403 Forbidden'); return; }
    sessionOf(req).then((session) => {
      if (!session) refuse('401 Unauthorized');
      else wss.handleUpgrade(req, socket, head, (ws) => terminal(ws, session));
    }).catch(() => refuse('500 Internal Server Error'));
  });

  /**
   * Binary frames are what is typed and printed. Text frames are ours: { cols, rows } from the page (the first one
   * starts it), and { opened }, { ended } or { error } to it.
   * It lives only as long as the web session it came with, also before it has started.
   */
  function terminal(ws, { id, user, expiresAt }) {
    const gone = new AbortController();
    let term = null;
    let started = false;
    let typed = 0;
    let printed = 0;
    let alive = true;
    const tell = (msg) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg)); };
    const stop = (error) => { if (error) tell({ error }); gone.abort(); ws.close(); };
    const text = new TextDecoder();
    const valid = () => live(id).then(Boolean, () => false);
    const entry = { session: id, user, end: () => stop('signed_out') };
    terminals.add(entry);
    const expiry = setTimeout(entry.end, Math.min(2 ** 31 - 1, Math.max(0, expiresAt - Date.now()))); // a longer wait would fire at once; the look below ends it in time
    const beat = setInterval(async () => {
      if (!alive) { ws.terminate(); return; }
      alive = false;
      ws.ping();
      if (!await valid()) entry.end();
    }, recheckMs);
    ws.on('pong', () => { alive = true; });
    ws.on('error', () => {});
    ws.on('close', () => { clearInterval(beat); clearTimeout(expiry); terminals.delete(entry); gone.abort(); });

    const begin = async (size) => {
      try {
        if (!await valid()) { entry.end(); return; }
        const { exitCode } = await onboarding.signIn(user, {
          ...size,
          signal: gone.signal,
          claim: () => still(id),
          onOutput: (data) => {
            printed += data.length;
            if (printed > PRINTED_MAX || ws.bufferedAmount > BEHIND_MAX) stop('too_much_output');
            else if (ws.readyState === ws.OPEN) ws.send(data, { binary: true });
          },
        }, (t) => {
          term = t;
          log('terminal opened', { user });
          tell({ opened: true });
        });
        tell({ ended: true, ok: exitCode === 0 });
      } catch (err) {
        tell({ error: err instanceof Refused ? err.code : 'failed' });
      } finally {
        if (term) log('terminal closed', { user });
        ws.close();
      }
    };

    ws.on('message', (data, binary) => {
      if (gone.signal.aborted) return;
      if (binary) {
        typed += data.length;
        if (typed > TYPED_MAX) { stop('too_much_input'); return; }
        term?.write(text.decode(data, { stream: true })).catch(() => stop('failed'));
        return;
      }
      let size = null;
      try {
        const { cols, rows } = JSON.parse(data.toString('utf8'));
        if ([cols, rows].every((n) => Number.isInteger(n) && n >= 2 && n <= 500)) size = { cols, rows };
      } catch { /* not ours */ }
      if (!size) { stop('bad_request'); return; }
      if (!started) { started = true; begin(size); } else term?.resize(size).catch(() => {});
    });
  }

  server.on('close', () => { for (const ws of wss.clients) ws.terminate(); });
  return server;
}
