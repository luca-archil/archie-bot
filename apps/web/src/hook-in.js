// POST /hook/<secret>: how another service wakes a bot. It has no session and needs none: whoever has the address may send, and gets nothing
// back but whether it was taken. The address is a secret, so nothing here is ever logged but fixed words.
import { HOOK_SECRET } from '@archie/triggers';

const AT_ONCE = 32;
const BODY_MAX = 64 * 1024;
const BODY_MS = 10_000;

/** @param {{ hooks: { admit: Function, take: Function }|null, bodyMs?: number }} o */
export function createHookIn({ hooks, bodyMs = BODY_MS }) {
  let now = 0;
  /** What is sent, as text. Null: too much of it, too slow or gone. Throws a TypeError when it is not text. */
  async function read(req) {
    const parts = [];
    let size = 0;
    const slow = setTimeout(() => req.destroy(), bodyMs);
    try {
      for await (const chunk of req) {
        size += chunk.length;
        if (size > BODY_MAX) return null;
        parts.push(chunk);
      }
    } finally { clearTimeout(slow); }
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts));
  }
  /** Answers [status, code]. Everything that isn't a link that works now, the switch being off too, is the same 404; when too many come at once, every address of the right shape is the same 429. */
  return async function hookIn(req, path) {
    const secret = path.slice('/hook/'.length);
    if (!hooks || req.method !== 'POST' || !HOOK_SECRET.test(secret)) return [404, 'not_found'];
    if (now >= AT_ONCE) return [429, 'busy'];
    now += 1;
    try {
      if (!await hooks.admit(secret)) return [404, 'not_found'];
      if (![undefined, 'identity'].includes(req.headers['content-encoding'])) return [415, 'not_text'];
      if (Number(req.headers['content-length']) > BODY_MAX) return [413, 'too_big'];
      let body;
      try { body = await read(req); } catch (err) {
        if (err instanceof TypeError) return [415, 'not_text'];
        return null; // the sender is gone, or took too long
      }
      if (body === null) return [413, 'too_big'];
      return { gone: [404, 'not_found'], full: [429, 'busy'], taken: [202, null] }[await hooks.take(secret, body)];
    } finally { now -= 1; }
  };
}
