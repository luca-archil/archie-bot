// What may become a fact that all of a person's bots read. Everything here comes from a bot, which may have been talked
// into it by a web page: the person sees exactly this text before anything is shared, so nothing in it may be hidden.
import { createHash } from 'node:crypto';

export const FACT_MAX = 300; // characters

// Characters nobody sees, or that change how others are shown. U+FE0F only makes an emoji colourful.
const HIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/u;
const MARKUP = /[<>`]/; // would end the section of the prompt, or the part of the card, that the fact is shown in
const LINK = /[a-z][a-z0-9+.-]*:\/\/|\b(?:mailto:|javascript:|tel:|data:[a-z]+\/)|\bwww\.|\]\(|[\p{L}\p{N}-]+\.(?:xn--[a-z0-9-]+|\p{L}{2,})(?![\p{L}\p{N}])|\b\d{1,3}(?:\.\d{1,3}){3}\b/iu;
const SECRETS = [
  /\b(?:sk|pk|rk)[-_][a-z0-9_-]{8,}/i, /\bgh[pousr]_[a-z0-9]{10,}/i, /\bgithub_pat_/i, /\bglpat-/i, /\bxox[a-z]-/i, /\bxapp-/i,
  /\b(?:AKIA|ASIA)[A-Z0-9]{12,}/, /\bAIza[\w-]{20,}/, /\beyJ[\w-]{8,}/, /-----BEGIN/,
  /\b(?:password|passwd|passcode|passphrase|pass ?word|pin(?: code)?|cvv|cvc|api[ _-]?key|secret(?: key)?|(?:access |auth |bot )?token|recovery code|seed phrase)\b[^.]{0,12}?(?:\bis\b|\bare\b|[:=])/i,
];
/** A long run of letters and digits mixed looks like a key, whatever it is called. */
const keyLike = (s) => (s.match(/[A-Za-z0-9_+/=-]{20,}/g) ?? []).some((w) => /\d/.test(w) && /[A-Za-z]/.test(w));
/** A payment card number, with or without spaces. */
function cardNumber(s) {
  return (s.match(/\d(?:[ -]?\d){12,18}/g) ?? []).some((run) => {
    const digits = [...run.replace(/\D/g, '')].reverse().map(Number);
    return digits.reduce((sum, d, i) => sum + (i % 2 ? (d * 2 > 9 ? d * 2 - 9 : d * 2) : d), 0) % 10 === 0;
  });
}

// Look-alikes (full-width letters, dots and colons) are judged as what they look like.
const looks = (text) => [text, text.normalize('NFKC').replace(/[。․]/g, '.')];
const secret = (s) => SECRETS.some((re) => re.test(s)) || keyLike(s) || cardNumber(s);
/** Does it look like there is a password, key or card number in it? */
export const holdsSecret = (text) => looks(text).some(secret);

/**
 * @param {unknown} input
 * @returns {{ text: string }|{ refused: 'not_text'|'empty'|'too_long'|'hidden'|'markup'|'link'|'secret' }}
 */
export function checkFact(input) {
  if (typeof input !== 'string') return { refused: 'not_text' };
  if (input.length > FACT_MAX * 4) return { refused: 'too_long' };
  const text = input.normalize('NFC').trim();
  if (!text) return { refused: 'empty' };
  if ([...text].length > FACT_MAX) return { refused: 'too_long' };
  if (HIDDEN.test(text.replaceAll('️', ''))) return { refused: 'hidden' };
  for (const s of looks(text)) {
    if (MARKUP.test(s)) return { refused: 'markup' };
    if (secret(s)) return { refused: 'secret' };
    if (LINK.test(s)) return { refused: 'link' };
  }
  return { text };
}

/** The same for facts that differ only in case, spacing or the punctuation at the end. */
export function fingerprint(text) {
  const same = text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').replace(/[\s.!]+$/, '').trim();
  return createHash('sha256').update(same || text).digest('hex');
}
