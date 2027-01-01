// Everything a bot may do in Discord and Slack with its own app: which calls there are, whether one was asked for rightly, and what its card says. Nothing here sends anything.
//
// A bot names a call from the list and gives its fields. It never gives an address, a method or a header: those stand in the list, and what goes into an address is an id,
// an invite's code or an emoji, nothing else. A field that isn't in the list is refused, not left out quietly: what the card shows is what is sent.
import * as discord from './discord.js';
import * as slack from './slack.js';
import DISCORD from './discord-fields.js';
import SLACK from './slack-fields.js';

const SERVICES = Object.freeze({ discord: { ...discord, all: DISCORD }, slack: { ...slack, all: SLACK } });
const own = (o, k) => (typeof k === 'string' && Object.hasOwn(o, k) ? o[k] : undefined);
const plainObject = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const clip = (s, n) => (s.length > n ? `${s.slice(0, n).replace(/[\ud800-\udbff]$/, '')}…` : s);

const ID = /^\d{15,20}$/;
const CODE = /^[\w-]{1,100}$/;
const inPath = (path) => [...(path ?? '').matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
/** An emoji in an address: one of a server's own, or one that isn't plain letters. So never "..", and nothing that ends the address. */
const isEmoji = (v) => /^\w{2,32}:\d{15,20}$/.test(v) || (v.length <= 40 && /[^\p{ASCII}]/u.test(v) && !/[\s./\\?&%\p{Cc}]/u.test(v));
const fitsPath = (k, v) => typeof v === 'string' && (k === 'emoji_name' ? isEmoji(v) : k === 'code' ? CODE.test(v) : ID.test(v));

/** The sentence of a call, before its fields are filled in. */
const saysOf = (service, id, args = {}) => { const says = own(SERVICES[service].CHANGES, id)?.says; return (typeof says === 'function' ? says(args) : says) ?? ''; };

/** The fields of a call: { name: { is, required, where } }, or null when there is no such call. */
function fieldsOf(service, id) {
  const call = own(SERVICES[service].all, id);
  if (!call) return null;
  const says = saysOf(service, id).replace(/\[[^\]]*\]/g, '');
  const wanted = new Set([...says.matchAll(/\{(\w+)\}/g)].map((m) => m[1])); // what the card's sentence can't do without
  const all = Object.fromEntries(inPath(call.path).map((k) => [k, { is: k === 'emoji_name' ? 'an emoji, or name:id for one of the server' : k === 'code' ? 'string' : 'id', required: true, where: 'path' }]));
  for (const where of ['query', 'body']) for (const [k, is] of Object.entries(call[where] ?? {})) {
    const name = k.replace(/\?$/, '');
    all[name] = { is, required: k === name || wanted.has(name), where };
  }
  return all;
}

function fits(is, v) {
  if (v === null) return / or null$/.test(is);
  if (is === 'id' || is === 'id or null') return typeof v === 'string' && ID.test(v);
  const kind = /^(string|integer|number|boolean|array|time like)\b/.exec(is)?.[1];
  if (kind === 'string' || kind === 'time like') return typeof v === 'string';
  if (kind === 'integer') return Number.isInteger(v) || (typeof v === 'string' && /^\d{1,20}$/.test(v)); // permissions are numbers written as text
  if (kind === 'number') return typeof v === 'number' && Number.isFinite(v);
  if (kind === 'boolean') return typeof v === 'boolean';
  if (kind === 'array') return Array.isArray(v) || typeof v === 'string';
  if (is === 'none or full') return v === 'none' || v === 'full';
  if (is.startsWith('[')) return Array.isArray(v);
  if (is.startsWith('{') || is.startsWith('object')) return plainObject(v);
  return true;
}
/** A field that may stand nowhere in what is sent. Its name, or null. */
function hidden(nowhere, v) {
  if (typeof v === 'string' && /^\s*[[{]/.test(v)) { // Slack takes lists and objects as text too
    try { return hidden(nowhere, JSON.parse(v)); } catch { return null; }
  }
  if (v === null || typeof v !== 'object') return null;
  for (const [k, x] of Object.entries(v)) {
    if (!Array.isArray(v) && Object.hasOwn(nowhere, k)) return k;
    const deeper = hidden(nowhere, x);
    if (deeper) return deeper;
  }
  return null;
}

/** Text that isn't whole characters is sent as something else than it is shown. */
const wellFormed = (v) => (typeof v === 'string' ? v.isWellFormed() : v === null || typeof v !== 'object' || Object.entries(v).every(([k, x]) => k.isWellFormed() && wellFormed(x)));

/** Messages in Discord notify nobody unless it is asked for: { the field that holds the message, or '' for the call itself }. */
const TELLS = Object.freeze({ create_message: '', update_message: '', create_thread: 'message' });
const QUIET = Object.freeze({ parse: [] });
/** In Slack only what is written as a mention is one, unless it is asked for: it never looks for names in the words by itself. */
const QUIET_SLACK = Object.freeze({ parse: 'none', link_names: false, reply_broadcast: false });

/** The fields as they are sent, with the quiet ones that weren't given. The card is made from these too. For what requestOf() finds right. */
export function effective(service, id, args) {
  if (service === 'slack') {
    const takes = fieldsOf(service, id);
    const given = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== null));
    return { ...(id.startsWith('chat.') && Object.fromEntries(Object.entries(QUIET_SLACK).filter(([k]) => Object.hasOwn(takes, k)))), ...given };
  }
  if (!Object.hasOwn(TELLS, id)) return args;
  const inside = TELLS[id];
  const quiet = (m) => ({ ...m, allowed_mentions: m.allowed_mentions ?? QUIET });
  return !inside ? quiet(args) : plainObject(args[inside]) ? { ...args, [inside]: quiet(args[inside]) } : args;
}

export const reads = (service, id) => own(SERVICES[service].all, id) !== undefined && own(SERVICES[service].CHANGES, id) === undefined;
export const changes = (service, id) => own(SERVICES[service].all, id) !== undefined && own(SERVICES[service].CHANGES, id) !== undefined;
/** True unless the list says that this, with these fields, can be put right. */
export const forGood = (service, id, args = {}) => {
  if (!changes(service, id)) return false;
  const is = own(SERVICES[service].CHANGES, id).forGood;
  return (typeof is === 'function' ? is(args) : is) !== false;
};

/**
 * What to send for a call, or what is wrong with it, in words for the bot.
 * @returns {{ problem: string } | { request: { method: string, path: string, query: [string, string][], body?: unknown } }}  Slack's body is a form: [name, text][]
 */
export function requestOf(service, id, args) {
  const it = SERVICES[service];
  const call = own(it.all, id);
  if (!call) {
    const why = typeof id === 'string' && (own(it.LEFT_OUT, id) ?? (service === 'slack' && Object.entries(it.LEFT_OUT).find(([k]) => id.startsWith(k))?.[1]));
    return { problem: why ? `archie doesn't do that one: ${why}.` : 'There is no such action. Look for it with find.' };
  }
  if (!plainObject(args)) return { problem: 'The fields of the action are missing.' };
  const fields = fieldsOf(service, id);
  for (const k of Object.keys(args)) {
    if (Object.hasOwn(fields, k)) continue;
    const why = own(it.NO_FIELDS, k);
    return { problem: why ? `"${k}" can't be used: ${why}.` : `There is no "${k.slice(0, 40)}" here. It takes: ${Object.keys(fields).join(', ') || 'nothing'}.` };
  }
  for (const [k, f] of Object.entries(fields)) {
    if (!Object.hasOwn(args, k)) { if (f.required) return { problem: `"${k}" is missing.` }; continue; }
    if (!(f.where === 'path' ? fitsPath(k, args[k]) : fits(f.is, args[k]))) return { problem: `"${k}" isn't right. It should be: ${clip(f.is, 200)}.` };
  }
  if (!wellFormed(args)) return { problem: 'A text in it has broken characters.' };
  const nowhere = hidden(it.NOWHERE, args);
  if (nowhere) return { problem: `"${nowhere}" can't be used: ${it.NOWHERE[nowhere]}.` };
  const sent = effective(service, id, args);
  const part = (where) => Object.entries(sent).filter(([k]) => fields[k].where === where);
  if (service === 'slack') {
    const text = (v) => (typeof v === 'string' ? v : Array.isArray(v) && v.every((x) => typeof x === 'string') ? v.join(',') : JSON.stringify(v));
    return { request: { method: 'POST', path: `/${id}`, query: [], body: part('body').map(([k, v]) => [k, text(v)]) } };
  }
  const path = call.path.replace(/\{(\w+)\}/g, (_, k) => encodeURIComponent(args[k]));
  const query = part('query').filter(([, v]) => v !== null).flatMap(([k, v]) => [v].flat().map((x) => [k, String(x)]));
  const body = call.whole ? args.list : call.body ? Object.fromEntries(part('body')) : undefined;
  return { request: { method: call.method, path, query, ...(body !== undefined && { body }) } };
}

/**
 * Something from outside, inside a sentence of the card: as code, which both services show letter by letter, so it can't format, mention, link or pass for archie's words.
 * What is invisible, breaks the line or turns the reading around is written out.
 */
const said = (v) => {
  const text = clip(String(v), 80).replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}\p{Cs}\p{Default_Ignorable_Code_Point}]|(?! )\p{Zs}/gu, (c) => `\\u{${c.codePointAt(0).toString(16)}}`)
    .replace(/`/g, "'").replace(/</g, '‹').replace(/>/g, '›').replace(/&/g, '＆');
  return text.trim() ? `\`${text}\`` : 'an empty text';
};
/** One field in a sentence. named: its name as archie looked it up, null when it couldn't, undefined when there is nothing to look up. */
function inWords(field, v, named) {
  if (Array.isArray(v)) return v.length ? `${v.slice(0, 5).map((x) => inWords(field, x, named)).join(', ')}${v.length > 5 ? ` and ${v.length - 5} more` : ''}` : 'nobody or nothing';
  if (v !== null && typeof v === 'object') return 'what is below';
  if (v === null) return 'nothing';
  const name = typeof v === 'string' ? named?.(field, v) : undefined;
  return name === undefined ? said(v) : name === null ? `${said(v)} (its name wasn't found)` : said(name);
}

/** A field and its name, for a card, as describe() writes them. */
export const called = inWords;

/** Which permissions a number stands for. */
export function permissionsIn(bits) {
  let left = BigInt(bits);
  const names = [];
  for (const [bit, name] of Object.values(discord.PERMISSIONS)) if (left & (1n << BigInt(bit))) { names.push(name); left &= ~(1n << BigInt(bit)); }
  if (left) names.push('one that archie doesn\'t know');
  return names;
}
const POWERS = Object.freeze({ permissions: 'Permissions', allow: 'Allowed', deny: 'Not allowed' });
/** A number says nothing to whoever has to allow it. */
function powers(v, found = []) {
  if (v === null || typeof v !== 'object') return found;
  for (const [k, x] of Object.entries(v)) {
    if (!Array.isArray(v) && Object.hasOwn(POWERS, k) && /^\d{1,20}$/.test(String(x))) found.push(`${POWERS[k]}: ${permissionsIn(x).join(', ') || 'none'}.`);
    else powers(x, found);
  }
  return found;
}
/** Who a message notifies. */
function notifies(service, id, args, named) {
  if (service === 'discord') {
    if (!Object.hasOwn(TELLS, id)) return [];
    const m = TELLS[id] ? args[TELLS[id]] : args;
    if (!plainObject(m)) return [];
    const a = m.allowed_mentions;
    const parse = Array.isArray(a?.parse) ? a.parse : [];
    const who = [parse.includes('everyone') && 'everybody (@everyone and @here)', (parse.includes('roles') || a?.roles?.length) && 'roles it names', (parse.includes('users') || a?.users?.length) && 'people it names', a?.replied_user && 'who it answers'].filter(Boolean);
    return [who.length ? `It can notify ${who.join(', ')}.` : 'It notifies nobody by name.'];
  }
  const text = textsIn(args).join('\n');
  const people = [...new Set([...text.matchAll(/(?:<|\]\()[@!]([UW][A-Z0-9]+)/g)].map((m) => m[1]))];
  const byName = args.link_names === true || ('parse' in args && args.parse !== 'none'); // Slack looks for names in the words
  return [
    (/<!(channel|here|everyone)\b/i.test(text) || /@(channel|here|everyone)\b/i.test(text)) && 'It can notify everybody in the channel.',
    /<!subteam/i.test(text) && 'It can notify a user group.',
    people.length > 0 && `It can notify ${inWords('user', people, named)}.`,
    byName && 'It can notify anybody, and any group, whose name stands in it after an @.',
    args.reply_broadcast === true && 'Everybody in the channel sees it too, not only those in the thread.',
  ].filter(Boolean);
}
/** Every text in what is sent, however deep. */
const textsIn = (v) => (typeof v === 'string' ? [v] : v === null || typeof v !== 'object' ? [] : Object.values(v).flatMap(textsIn));

/**
 * What a card says about a call that requestOf() finds right, in the light markup both services share. It is ready to show: escaping it again would spoil it.
 * @param {(field: string, value: string) => string|null|undefined} [named]
 */
export function describe(service, id, args, named) {
  const sent = effective(service, id, args);
  const change = changes(service, id);
  const values = service === 'discord' ? own(discord.VALUES, id) : undefined;
  const one = (k) => { const v = own(sent, k) ?? null; return own(own(values ?? {}, k) ?? {}, String(v)) ?? inWords(k, v, named); };
  const fill = (s) => s.replace(/\{(\w+)\}/g, (_, k) => one(k));
  // Read once, from left to right: what a field says is never taken for a part of the sentence.
  const says = change
    ? saysOf(service, id, sent).replace(/\[([^\]]*)\]|\{(\w+)\}/g, (all, maybe) => (maybe === undefined ? fill(all) : [...maybe.matchAll(/\{(\w+)\}/g)].every((m) => own(sent, m[1]) !== undefined) ? fill(maybe) : ''))
    : `Look up “${id.replace(/[_.]/g, ' ')}”`;
  return { says: `${says}.`, notes: change ? [...notifies(service, id, sent, named), ...(service === 'discord' ? powers(sent) : [])] : [], forGood: forGood(service, id, sent) };
}

/** What the app needs for a call: names of permissions in Discord, scopes in Slack (any one of them). */
export function needs(service, id, args = {}) {
  if (service === 'slack') return own(SLACK, id)?.scopes ?? [];
  const change = own(discord.CHANGES, id);
  return change ? [...new Set(change.needs.flatMap((n) => (typeof n === 'function' ? n(args) : [n])))] : own(discord.READ_NEEDS, id) ?? ['VIEW_CHANNEL'];
}

/**
 * Why the service said no, when that is about what the app may do. Null when it is about something else.
 * @param {{ code?: number, error?: string, needed?: string }} answer  Discord's code, or Slack's error and the scope it names
 * @param {bigint|null} [have]  the bot's permissions there, when archie could work them out
 */
export function missing(service, id, args, answer, have = null) {
  if (service === 'slack') {
    if (answer?.error === 'not_in_channel') return "The app isn't in that channel. Somebody there can add it with /invite.";
    if (answer?.error !== 'missing_scope') return null;
    const scopes = typeof answer.needed === 'string' && /^[\w.:,\s-]{1,300}$/.test(answer.needed) ? answer.needed.split(/[\s,]+/).filter(Boolean) : needs(service, id);
    return `The Slack app is missing a scope. Add ${scopes.join(' or ')} under OAuth & Permissions, Bot Token Scopes, at api.slack.com/apps, then install the app again.`;
  }
  if (answer?.code !== 50013 && answer?.code !== 50001) return null;
  const all = needs(service, id, args);
  const lacks = have === null ? all : have & (1n << 3n) ? [] : all.filter((n) => !(have & (1n << BigInt(discord.PERMISSIONS[n][0]))));
  const names = lacks.map((n) => discord.PERMISSIONS[n][1]).join(' and ');
  const order = "Its own role has to stand above the role or person it changes: move it up under Server Settings, Roles.";
  if (!lacks.length) return `The bot isn't allowed to do that. ${order}`;
  return `The bot ${have === null ? 'may be' : 'is'} missing a permission in Discord. Give its role ${names} under Server Settings, Roles, and look at the channel's own permissions too.${have === null && all.some((n) => ['MANAGE_ROLES', 'KICK_MEMBERS', 'BAN_MEMBERS', 'MANAGE_NICKNAMES', 'MODERATE_MEMBERS'].includes(n)) ? ` ${order}` : ''}`;
}

const MOST_FOUND = 8;
const wordsIn = (s) => s.toLowerCase().replace(/([a-z])([A-Z])/g, '$1 $2').split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1);
const stem = (w) => (w.length > 3 ? w.replace(/(ies|es|s)$/, '') : w);
/** Discord says guild where people say server, and the like. */
const ALSO = Object.freeze({ server: ['guild'], kick: ['member', 'delete'], timeout: ['member', 'update'], mute: ['member', 'update'], nickname: ['member', 'update'], history: ['message'], event: ['scheduled'], person: ['member', 'user'], people: ['member', 'user'] });
/** And Slack's own names for what people call otherwise. Each counts as the word itself. */
const SLACK_SAYS = Object.freeze({ message: ['history', 'replies'], messages: ['history', 'replies'], channel: ['conversations'], channels: ['conversations'], role: ['usergroups'], roles: ['usergroups'], group: ['usergroups'], groups: ['usergroups'] });
/** The calls that fit some words best, each with what it takes, what it needs and what it does. */
export function find(service, words) {
  const it = SERVICES[service];
  const asked = wordsIn(String(words)).slice(0, 12);
  const scored = Object.keys(it.all).map((id) => {
    const name = new Set(wordsIn(id.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ')).map(stem));
    const says = new Set(wordsIn(saysOf(service, id)).map(stem));
    const score = asked.reduce((n, w) => n + (name.has(stem(w)) || (service === 'slack' && (own(SLACK_SAYS, w) ?? []).some((o) => name.has(stem(o)))) ? 3 : 0) + (says.has(stem(w)) ? 2 : 0) + ((own(ALSO, w) ?? own(ALSO, stem(w)) ?? []).filter((o) => name.has(stem(o))).length), 0);
    return { id, score, size: name.size };
  }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score || a.size - b.size || (a.id < b.id ? -1 : 1));
  return scored.slice(0, MOST_FOUND).map(({ id }) => ({
    action: id, ...(own(it.CHANGES, id) ? { does: saysOf(service, id).replace(/[[\]]/g, ''), changes: true, forGood: typeof it.CHANGES[id].forGood === 'function' ? 'with some fields' : forGood(service, id) } : { changes: false }),
    fields: Object.fromEntries(Object.entries(fieldsOf(service, id)).map(([k, f]) => [`${k}${f.required ? '' : '?'}`, f.is])),
    needs: needs(service, id).map((n) => (service === 'discord' ? discord.PERMISSIONS[n][1] : n)),
  }));
}
/** Every call by name, for a bot that finds nothing. */
export const names = (service) => Object.keys(SERVICES[service].all);

const SECRET_KEY = /token|secret|password/i;
const HOOK = /https?:\/\/[^\s"'<>]*\/(?:api\/(?:v\d+\/)?webhooks\/\d+\/|(?:services|workflows|triggers)\/[TE])[^\s"'<>]*/gi;
// What Slack's and Discord's own tokens look like, whoever's they are: somebody may have pasted one into a message.
const TOKEN = /\bx(?:ox[a-z]|app)(?:\.xox[a-z])?-[\w-]{8,}|\b[\w-]{23,30}\.[\w-]{6,7}\.[\w-]{27,}/g;
/** A service's answer without what must not reach a bot: the app's own secrets, any token, and the addresses that anybody can post with. */
export function clean(answer, secrets = []) {
  const known = secrets.filter((s) => typeof s === 'string' && s.length >= 8);
  const walk = (v) => {
    if (typeof v === 'string') return known.reduce((s, k) => s.replaceAll(k, '(left out)'), v).replace(HOOK, '(a secret address, left out)').replace(TOKEN, '(left out)');
    if (Array.isArray(v)) return v.map(walk);
    if (v === null || typeof v !== 'object') return v;
    // An audit log names what changed: { key: 'token', new_value: … }.
    if (typeof v.key === 'string' && SECRET_KEY.test(v.key)) return { key: v.key };
    return Object.fromEntries(Object.entries(v).filter(([k]) => !SECRET_KEY.test(k)).map(([k, x]) => [walk(k), walk(x)]));
  };
  return walk(answer);
}
