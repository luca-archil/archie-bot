// Checks the public persona (name and description) a managed Slack app will show.
// Pure: no network, no clock. Every refusal has a stable machine reason code.

export const NAME_MAX = 35;
export const DESCRIPTION_MAX = 80;

/** Words nobody may impersonate. Compared as confusable skeletons. */
export const RESERVED = Object.freeze([
  'slackbot', 'slack', 'archie', 'archil', 'admin', 'support', 'security', 'system', 'bot',
  'everyone', 'here', 'channel', 'workspace', 'staff', 'official', 'help',
]);

// Characters Slack uses for mentions, links and manifest markup.
const NAME_RESERVED_CHARS = /[<>&@#|`]/u;
const DESC_RESERVED_CHARS = /[<>@`]/u;
// Invisible, formatting, control, bidi, private-use, unassigned, surrogate, variation selector, tag.
const HIDDEN = /[\p{Cf}\p{Cc}\p{Cs}\p{Co}\p{Cn}\p{Default_Ignorable_Code_Point}\p{Variation_Selector}\u{E0000}-\u{E007F}⠀]/u;

const CONFUSABLE = {
  // Cyrillic
  а: 'a', в: 'b', е: 'e', ё: 'e', к: 'k', м: 'm', н: 'h', о: 'o', р: 'p', с: 'c', т: 't', у: 'y', х: 'x',
  і: 'l', ї: 'l', ј: 'j', ѕ: 's', һ: 'h', ԁ: 'd', ԛ: 'q', ԝ: 'w', ӏ: 'l', ѵ: 'v', ь: 'b', ү: 'y', ɡ: 'g',
  // Greek
  α: 'a', β: 'b', γ: 'y', ε: 'e', η: 'n', ι: 'l', κ: 'k', μ: 'u', ν: 'v', ο: 'o', ρ: 'p', σ: 'o', τ: 't', υ: 'u', χ: 'x', ω: 'w',
  // Latin lookalikes
  ı: 'l', ł: 'l', ø: 'o', đ: 'd', ɩ: 'l', ʏ: 'y', ⅼ: 'l', ǀ: 'l',
  // Digit and symbol lookalikes. i, l, 1, | and ! all fold to l; o and 0 to o.
  i: 'l', 1: 'l', '|': 'l', '!': 'l', 0: 'o', 3: 'e', 4: 'a', 5: 's', 7: 't', $: 's', '@': 'a',
};

/** The confusable skeleton: what two lookalike names have in common. */
export function skeleton(text) {
  let s = String(text).normalize('NFKC').toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');
  s = [...s].map((c) => CONFUSABLE[c] ?? c).join('');
  s = s.replace(/[^\p{L}\p{N}]/gu, '');
  return s.replace(/rn/g, 'm').replace(/vv/g, 'w');
}

const tokens = (text) => text.normalize('NFKC').split(/[^\p{L}\p{N}$|]+/u).filter(Boolean).map(skeleton).filter(Boolean);

/** True when a reserved skeleton is the whole name, a whole word, or a run of words spelled out. */
function hitsReserved(name, reservedKeys) {
  const t = tokens(name);
  for (let i = 0; i < t.length; i++) {
    let run = '';
    for (let j = i; j < t.length; j++) {
      run += t[j];
      if (reservedKeys.has(run)) return true;
    }
  }
  return reservedKeys.has(skeleton(name));
}

function clean(value, kind, max, badChars) {
  if (typeof value !== 'string') return { reason: `${kind}_invalid_type` };
  const text = value.normalize('NFKC');
  if (HIDDEN.test(text)) return { reason: `${kind}_hidden_characters` };
  if (/[^\S ]/u.test(text) || /[\p{Z}]/u.test(text.replace(/ /g, ''))) return { reason: `${kind}_whitespace` };
  const trimmed = text.trim();
  if (/ {2,}/.test(trimmed)) return { reason: `${kind}_whitespace` };
  if (!trimmed) return { reason: `${kind}_empty` };
  if ([...trimmed].length > max) return { reason: `${kind}_too_long` };
  if (badChars.test(trimmed)) return { reason: `${kind}_reserved_characters` };
  return { text: trimmed };
}

/**
 * @param {{name: unknown, description: unknown}} persona
 * @param {{reserved?: Iterable<string>, existingNames?: Iterable<string>}} [opts]
 * @returns {{ok: true, name: string, description: string, nameKey: string} | {ok: false, reason: string}}
 */
export function checkPersona(persona, { reserved = [], existingNames = [] } = {}) {
  const { name, description } = persona ?? {};
  const n = clean(name, 'name', NAME_MAX, NAME_RESERVED_CHARS);
  if (n.reason) return { ok: false, reason: n.reason };
  const d = clean(description, 'description', DESCRIPTION_MAX, DESC_RESERVED_CHARS);
  if (d.reason) return { ok: false, reason: d.reason };
  const nameKey = skeleton(n.text);
  if (!nameKey) return { ok: false, reason: 'name_unusable' };
  const reservedKeys = new Set([...RESERVED, ...reserved].map(skeleton).filter(Boolean));
  if (hitsReserved(n.text, reservedKeys)) return { ok: false, reason: 'name_reserved' };
  for (const other of existingNames) if (skeleton(other) === nameKey) return { ok: false, reason: 'name_taken' };
  return { ok: true, name: n.text, description: d.text, nameKey };
}
