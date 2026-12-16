/** Cut a long text into messages: at line or word ends where possible, never inside a character. At least one part. */
export function split(text, max) {
  const out = [];
  let rest = text;
  while (rest.length > max) {
    const part = rest.slice(0, max);
    let at = Math.max(part.lastIndexOf('\n'), part.lastIndexOf(' '));
    if (at < max / 2) at = /[\uD800-\uDBFF]$/.test(part) ? max - 1 : max;
    out.push(rest.slice(0, at).trimEnd());
    rest = rest.slice(at).trimStart();
  }
  if (rest || !out.length) out.push(rest);
  return out;
}
