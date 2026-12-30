// The owner changes the text of a call before they allow it, in a form in chat or on archie's page.
//  - Only the words of a call that writes something (EDITABLE in @archie/db), and only what a text box shows as it is. Everything else stays, above all who
//    and what the call is about.
//  - It sends nothing: the old request ends and another one, with a card of its own, takes its place (tool_approval_change, migration 0062). So what is
//    allowed is still exactly what a card showed.
import { EDITABLE } from '@archie/db';
import { mayCall } from '../limits.js';
import { bare, cardText, LONGEST, MAX_STRING, walked } from './approvals.js';

/** As many as a form in Discord has room for: the longest ones, in the order of the card. */
const FIELDS = 5;
const IDS = ['a', 'b', 'c', 'd', 'e']; // a field's id is a-z only
/** What a text box would not show, or not give back as it was. */
const UNSEEN = /(?![\n\t])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}\p{Cs}]/u;
/** Looks like the number of something, not like words. */
const isId = (s) => /^(?=.*\d)[\w-]{16,}$/.test(s);
/** As a form gives text back. */
const tidy = (s) => s.replace(/\r\n?/g, '\n').trim();

/**
 * The texts of a call that its owner can change.
 * @param {string} tool   @param {object} args
 * @returns {{ id: string, path: string[], label: string, value: string, lines: boolean }[]}
 */
export function editable(tool, args) {
  const names = EDITABLE.flatMap(({ calls, fields }) => (new RegExp(calls).test(tool) ? fields : []));
  const texts = (walked(args) ?? []).filter(({ path, value }) => path.length === 1 && names.includes(path[0]) && typeof value === 'string' && tidy(value) && !UNSEEN.test(value.replaceAll('\r\n', '\n')) && !isId(value));
  const picked = new Set([...texts].sort((a, b) => b.value.length - a.value.length).slice(0, FIELDS));
  return texts.filter((t) => picked.has(t)).map(({ path, value }, i) => ({
    id: IDS[i], path, value: tidy(value), lines: value.length > 60 || value.includes('\n'),
    label: bare(path[0]),
  }));
}

/** @typedef {{ userId: string, id: string, surface: string, workspaceId: string, actor: string }} Who   whoever answers, and where they were asked */

/**
 * A call that still waits, for whoever can answer it. message: the card that was pressed; without one it is for the form that press opened.
 * @param {{ query: Function }} db   @param {Who & { message?: { channelId: string, messageId: string } }} o
 * @returns {Promise<{ tool: string, args: object, connection: object, guest: boolean, leftMs: number, fields: ReturnType<typeof editable> } | null>}
 */
export async function openCall(db, { userId, id, surface, workspaceId, actor, message }) {
  const at = message === undefined ? [null, null] : [String(message?.channelId ?? ''), String(message?.messageId ?? '')];
  const { rows: [r] } = await db.query('SELECT * FROM tool_approval_open($1, $2, $3, $4, $5, $6, $7)', [userId, id, String(surface ?? ''), String(workspaceId ?? ''), String(actor ?? ''), ...at]);
  if (!r) return null;
  const args = JSON.parse(r.args_json);
  return { tool: r.tool, args, connection: r.shown, guest: r.guest, leftMs: r.left_ms, fields: editable(r.tool, args) };
}

/**
 * What comes of a form: errors by field, or the changes to make; none of them when it says what the call says already. A field that is missing stays as it is.
 * @param {NonNullable<Awaited<ReturnType<typeof openCall>>>} call   @param {Record<string, unknown>} values
 * @returns {{ errors: Record<string, string> } | { changes: { path: string[], value: string }[], args: object }}
 */
export function changesOf(call, values) {
  const args = structuredClone(call.args);
  const changed = [];
  const errors = {};
  for (const f of call.fields) {
    if (typeof values?.[f.id] !== 'string') continue;
    const value = tidy(values[f.id].replaceAll('\0', '').toWellFormed());
    if (value === f.value) continue; // also one that only had a space at its end: it keeps it
    if (!value) errors[f.id] = 'This can\'t be empty.';
    else if (value.length > MAX_STRING) errors[f.id] = `This can have at most ${MAX_STRING} characters.`;
    f.path.slice(0, -1).reduce((x, p) => x[p], args)[f.path.at(-1)] = value;
    changed.push({ id: f.id, path: f.path.map(String), value });
  }
  if (Object.keys(errors).length) return { errors };
  if (changed.length && !mayCall(call.connection.host, call.tool, args)) return { errors: Object.fromEntries(changed.map((c) => [c.id, 'archie can\'t send this to that tool.'])) };
  if (changed.length && cardText({ tool: call.tool, args, bot: 'Your bot', connection: call.connection, where: call.guest ? LONGEST : null }) === null) {
    return { errors: Object.fromEntries(changed.map((c) => [c.id, 'With this the card can\'t show the whole request. Make it shorter, or leave out unusual characters.'])) };
  }
  return { changes: changed.map(({ path, value }) => ({ path, value })), args };
}

/** Puts the changed call in the place of the one that waits. False: that one is over. @param {{ query: Function }} db   @param {Who} o */
export async function changeCall(db, { userId, id, surface, workspaceId, actor }, { args, changes }) {
  const { rows: [r] } = await db.query('SELECT tool_approval_change($1, $2, $3, $4, $5, $6, $7) AS done',
    [userId, id, String(surface ?? ''), String(workspaceId ?? ''), String(actor ?? ''), JSON.stringify(args), JSON.stringify(changes)]);
  return r.done === true;
}
