// Files people attach to messages. An adapter says only what they are called, their kind and size; what is in them is fetched for one run, right
// before it, and isn't kept (apps/worker/src/files.js).

const MB = 1024 * 1024;
/** For one run: how many files, the largest, and all of them together. */
export const FILE_LIMITS = Object.freeze({ count: 8, bytes: 10 * MB, all: 15 * MB });
/** How many of one message are remembered at all. */
const LISTED = 20;

/** A file's name as it can be shown among other words: nothing that could pass for a label, a new line, a mention or a path. */
export const fileName = (name) => {
  const s = [...String(name ?? '').normalize('NFC').replace(/[[\]()<>:@"`\\/\s\p{C}\p{Zl}\p{Zp}]+/gu, ' ').trim()];
  return (s.length > 80 ? [...s.slice(0, 70), '…', ...s.slice(-9)] : s).join('') || 'unnamed';
};

/** @param {{ id: string, name?: string, type?: string, size?: number }[]} list  @returns {import('./interfaces.js').SentFile[]} */
export const sentFiles = (list) => list.slice(0, LISTED).map(({ id, name, type, size }) => ({
  id, name: fileName(name), ...(typeof type === 'string' && /^[\w.+-]{1,60}\/[\w.+-]{1,100}$/.test(type) ? { type } : {}), ...(Number.isSafeInteger(size) && size >= 0 ? { size } : {}),
}));

/**
 * For a line with an earlier message: what came with it. With `into` (what recent() is given as o.files) the files are added there, and the line has their numbers.
 * at: the message. Call add() once the line is used.
 */
export function fileMarks(files, into, at) {
  const fresh = [];
  const text = files.map((f) => {
    let n = into ? into.findIndex((x) => x.id === f.id && x.at === at) + 1 : 0; // the same message can be shown twice
    if (!n && into && into.length + fresh.length < FILE_LIMITS.count) n = into.length + fresh.push({ ...f, at });
    return n ? ` (file ${n}: ${f.name})` : ` (a file you weren't given: ${f.name})`;
  }).join('');
  return { text, add: () => { into?.push(...fresh); } };
}

/** Why a file can't be given. tell: for the bot, to go on with "…: ". */
export const noFile = (tell, more) => Object.assign(new Error(`no file: ${tell}`), { refused: true, tell, ...more });
export const GONE = 'it was deleted, or this app can\'t see it';
export const TOO_LARGE = `it is larger than ${FILE_LIMITS.bytes / MB} MB`;

/** What a download answers, at most `max` bytes of it: one that is longer is ended, whatever it said its length was. */
export async function bytesOf(res, max = FILE_LIMITS.bytes) {
  const parts = [];
  let size = 0;
  if (Number(res.headers.get('content-length')) > max) { await res.body?.cancel().catch(() => {}); throw noFile(TOO_LARGE); }
  for await (const part of res.body ?? []) { // leaving the loop ends the download
    size += part.length;
    if (size > max) throw noFile(TOO_LARGE);
    parts.push(part);
  }
  return Buffer.concat(parts, size);
}

/**
 * Files for one run, as archie-cc-run reads them from its input (runtime-cc/src/files.js): a line of JSON about each, in order, then what is in them, one after
 * another. own: the person sent it with the message being answered; the others came with earlier ones. why: it can't be given.
 * @param {{ name: string, type?: string, own?: boolean, bytes?: Buffer, why?: string }[]} files
 */
export const packFiles = (files) => Buffer.concat([
  Buffer.from(`${JSON.stringify(files.map(({ name, type, own, bytes, why }) => ({ name, type, own: own === true, ...(bytes ? { size: bytes.length } : { why: why ?? 'it could not be fetched' }) })))}\n`),
  ...files.flatMap(({ bytes }) => (bytes ? [bytes] : [])),
]);
