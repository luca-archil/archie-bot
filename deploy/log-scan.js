// Scrubs service log lines before an operator prints them (archil.js diagnose). The service never logs secrets on
// purpose, but a library's error can repeat a connection string, a token or a signed address: anything shaped like
// one is replaced, and the count of changed lines is reported. Control characters go too, so a log line cannot drive
// the operator's terminal.
const PATTERNS = [
  /\bxox[abprs]-[A-Za-z0-9-]+/g, // Slack tokens
  /\bxapp-[A-Za-z0-9-]+/g, // Slack app tokens
  /\bsk-[A-Za-z0-9_-]{16,}/g, // Anthropic and other sk- keys
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, // GitHub tokens
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, // JWTs
  /\b[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}/g, // Discord bot tokens
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/?#]*@[^\s]*/gi, // an address carrying credentials, whole
  /\bhttps?:\/\/[^\s?#]+\?[^\s]*/gi, // an address with a query (signed upload or download addresses), whole
  /\b\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?\b/g, // an IPv4 address
  /\b[a-z0-9-]+(?:\.[a-z0-9-]+)+:\d{2,5}\b/gi, // a host with a port (a database or service address)
  /\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, // authorization values
  /\b[\w.-]*(?:key|token|secret|passw(?:or)?d|pwd|credential|auth)[\w.-]*["']?\s*[:=]\s*["']?[^\s"',;}]+/gi, // name=value
];
// A long run of key-like characters with letters and digits (a base64 or random key) unless it is plain hex: release,
// image and commit IDs are hex and help the reading.
// No slash in the run, so file paths stay readable; a base64 key split by one still leaves long runs.
const BLOB = /[A-Za-z0-9+_-]{24,}={0,2}/g;
const keyLike = (run) => !/^[a-f0-9]+$/i.test(run) && /[A-Za-z]/.test(run) && /[0-9]/.test(run);
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const MAX_LINE = 400;

/** The last `count` lines of `text`, scrubbed: { lines, redacted } with the number of lines changed by the scan. */
export function scrubbedTail(text, count = 200) {
  const all = String(text).split(/\r?\n/);
  if (all.at(-1) === '') all.pop();
  let redacted = 0;
  const lines = all.slice(-count).map((line) => {
    let clean = line.replace(CONTROL, '?');
    for (const pattern of PATTERNS) clean = clean.replace(pattern, '[redacted]');
    clean = clean.replace(BLOB, (run) => keyLike(run) ? '[redacted]' : run);
    if (clean !== line.replace(CONTROL, '?')) redacted++;
    return clean.length > MAX_LINE ? `${clean.slice(0, MAX_LINE)}…` : clean;
  });
  return { lines, redacted };
}
