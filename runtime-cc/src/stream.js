// Reading `claude -p --output-format stream-json --verbose` and turning its end into one outcome.
// Only the final `result` event, structured rate-limit records, the exit status and Claude Code's own
// error messages decide the outcome; text the model wrote never does.
//
// Nothing the child prints is persisted as is: transcriptEntry() keeps an allowlist of fields per event
// (tool inputs and tool results are reduced to names, ids and sizes), and classify() returns fixed
// messages and bounded fields only.

const MAX_TEXT = 20_000; // one assistant text block in the transcript
const word = (v, max = 40) => (typeof v === 'string' && /^[A-Za-z0-9_.:-]+$/.test(v) ? v.slice(0, max) : null);
const num = (v) => (Number.isFinite(v) ? v : null);

/** The part of a stream-json event that goes into transcript.jsonl. */
export function transcriptEntry(ev) {
  const type = word(ev?.type) ?? 'unknown';
  const subtype = word(ev?.subtype);
  switch (type) {
    case 'system':
      if (subtype === 'init') {
        return {
          type,
          subtype,
          session_id: word(ev.session_id, 64),
          model: word(ev.model, 80),
          permissionMode: word(ev.permissionMode),
          claude_code_version: word(ev.claude_code_version),
          tools: Array.isArray(ev.tools) ? ev.tools.map((t) => word(t, 80)).filter(Boolean).slice(0, 200) : [],
        };
      }
      if (subtype === 'api_retry') return { type, subtype, attempt: num(ev.attempt), error: word(ev.error), error_status: num(ev.error_status) };
      return { type, subtype };
    case 'rate_limit_event': {
      const i = ev.rate_limit_info ?? {};
      return { type, rate_limit_info: { status: word(i.status), resetsAt: num(i.resetsAt), rateLimitType: word(i.rateLimitType) } };
    }
    case 'assistant':
    case 'user': {
      const blocks = Array.isArray(ev.message?.content) ? ev.message.content : [];
      return {
        type,
        parent_tool_use_id: word(ev.parent_tool_use_id, 80),
        content: blocks.map((b) => {
          if (b?.type === 'text') return { type: 'text', text: String(b.text ?? '').slice(0, MAX_TEXT) };
          if (b?.type === 'tool_use') return { type: 'tool_use', id: word(b.id, 80), name: word(b.name, 120) };
          if (b?.type === 'tool_result') {
            return { type: 'tool_result', tool_use_id: word(b.tool_use_id, 80), is_error: b.is_error === true, bytes: JSON.stringify(b.content ?? '').length };
          }
          return { type: word(b?.type) ?? 'unknown' };
        }),
      };
    }
    case 'result':
      return {
        type,
        subtype,
        is_error: ev.is_error === true,
        num_turns: num(ev.num_turns),
        duration_ms: num(ev.duration_ms),
        total_cost_usd: num(ev.total_cost_usd),
        stop_reason: word(ev.stop_reason),
        usage: usageOf(ev),
        permission_denials: denialsOf(ev),
      };
    default:
      return { type, subtype };
  }
}

const STEP_OF = { Read: 'reads', Glob: 'reads', Grep: 'reads', Edit: 'writes', Write: 'writes', WebSearch: 'web', WebFetch: 'web', Bash: 'command' };
/** Which of STEPS (@archie/core) a stream-json event starts, or null. toolsDir: where the bot's outside tools are; a command that names it uses one. */
export function stepOf(ev, toolsDir = null) {
  const blocks = ev?.type === 'assistant' && Array.isArray(ev.message?.content) ? ev.message.content : [];
  const used = blocks.findLast((b) => b?.type === 'tool_use' && Object.hasOwn(STEP_OF, b.name));
  if (!used) return null;
  if (used.name === 'Bash' && toolsDir && String(used.input?.command ?? '').includes(toolsDir)) return 'tool';
  return STEP_OF[used.name];
}

/** Collects what a run needs from the stream, one line at a time. */
export function createStreamState() {
  return {
    sessionId: null,
    result: null,
    authFailed: false,
    throttled: false,
    quotaRejected: null, // { resetsAt, rateLimitType } from a rejected rate_limit_event
    badLines: 0,
    /** @returns {{ event: object|null, texts: string[] }} */
    push(line) {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        this.badLines += 1;
        return { event: null, texts: [] };
      }
      if (!event || typeof event !== 'object') return { event: null, texts: [] };
      const texts = [];
      if (event.type === 'system' && event.subtype === 'init') {
        this.sessionId = word(event.session_id, 64) ?? this.sessionId;
      } else if (event.type === 'system' && event.subtype === 'api_retry') {
        if (event.error === 'authentication_failed') this.authFailed = true;
        if (event.error === 'rate_limit' || event.error_status === 429 || event.error_status === 529) this.throttled = true;
      } else if (event.type === 'rate_limit_event') {
        const i = event.rate_limit_info ?? {};
        if (i.status === 'rejected') this.quotaRejected = { resetsAt: epochSeconds(i.resetsAt), rateLimitType: word(i.rateLimitType) };
      } else if (event.type === 'assistant' && event.error === 'authentication_failed') {
        // Claude Code's synthetic "Not logged in" / "Login expired" message carries this field.
        this.authFailed = true;
      } else if (event.type === 'assistant' && Array.isArray(event.message?.content) && !event.parent_tool_use_id) {
        for (const block of event.message.content) if (block?.type === 'text' && block.text) texts.push(String(block.text));
      } else if (event.type === 'result') {
        this.result = event;
        this.sessionId = word(event.session_id, 64) ?? this.sessionId;
      }
      return { event, texts };
    },
  };
}

export const REPLIES = Object.freeze({
  max_turns: 'I hit my step limit before finishing. Ask me to pick it up again if you still need it.',
  timeout: 'I ran out of time on this one before finishing. Ask me to pick it up again if you still need it.',
  usage_limit: "Your Claude plan's usage limit is reached, so I can't work on this right now.",
  throttled: 'Claude is busy right now and I could not finish this. Try again in a few minutes.',
  login_expired: "Your Claude sign-in has expired. Sign in again and I'll pick things back up.",
  sandbox_unavailable: "I can't run right now: my sandbox isn't set up. The archie-bot team has to fix this one.",
  error: 'Something went wrong on my side and I could not finish this.',
});

// Claude Code's messages (code.claude.com/docs/en/errors). Read only from the result's error fields and
// from stderr, never from model text; only fixed values derived from them are returned.
const WARNING_RE = /your login expires in (\d{1,3}) (day|hour|minute)s?|warning: this sign-in/i;
const LOGIN_RE =
  /login expired|login reached its time limit|please run \/login|claude login not accepted|oauth token (?:has )?(?:expired|revoked)|claude\.ai login expired|invalid api key|invalid authentication credentials|not logged in/i;
const LIMIT_RE = /(?:you've|you have) hit your (session|weekly|opus|usage) limit|(usage) limit reached/i;
const EPOCH_RE = /limit reached\|(\d{9,11})\b/i;
const SANDBOX_RE = /sandbox required but unavailable/i;
// "resets 3pm", "resets Mon 9:30am (Europe/Rome)": parsed into parts and rebuilt, never copied.
const RESET_RE = /\bresets? (?:at |on )?(?:(mon|tue|wed|thu|fri|sat|sun)[a-z]{0,6} )?(\d{1,2})(?::(\d{2}))? ?(am|pm)(?: \(([A-Za-z]{1,20}(?:\/[A-Za-z_]{1,30})?)\))?/i;
const DAYS = { mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat', sun: 'Sun' };
// Time zones come from a closed set (IANA names this Node knows, plus UTC) and are replaced by the canonical
// name from that set; anything else is dropped, so no text from the child is ever copied.
const ZONES = new Map(['UTC', ...Intl.supportedValuesOf('timeZone')].map((z) => [z.toLowerCase(), z]));

/** A reset time in seconds since the epoch, if it is a sane one (2020-2100). */
function epochSeconds(v) {
  const n = typeof v === 'string' ? Number(v) : v;
  return Number.isInteger(n) && n >= 1_577_836_800 && n <= 4_102_444_800 ? n : null;
}

function resetTextOf(said) {
  const m = RESET_RE.exec(said);
  if (!m) return null;
  const [, day, h, min, ampm, tz] = m;
  const hour = Number(h);
  if (hour < 1 || hour > 12 || (min !== undefined && Number(min) > 59)) return null;
  const time = `${hour}${min !== undefined ? `:${min}` : ''}${ampm.toLowerCase()}`;
  const zone = tz ? ZONES.get(tz.toLowerCase()) : undefined;
  return `${day ? `${DAYS[day.toLowerCase()]} ` : ''}${time}${zone ? ` (${zone})` : ''}`;
}

/** Claude Code's own failure text: the result when it is an error, its error list, and stderr. */
const failureText = (r, stderr) => [r?.is_error ? r.result : null, ...(Array.isArray(r?.errors) ? r.errors : []), stderr]
  .filter((x) => typeof x === 'string')
  .join('\n')
  .replace(new RegExp(WARNING_RE.source, 'gi'), ''); // "run /login to renew" is not a failed login

/** Anthropic turned the login or key down at some point, whatever else went wrong. */
export const credentialRejected = (state, stderr = '') => state.authFailed || LOGIN_RE.test(failureText(state.result, stderr));

/**
 * @param {ReturnType<typeof createStreamState>} state
 * @param {{ exitCode: number|null, signal: string|null, timedOut: boolean, overflow: string|null, stderr: string }} proc
 */
export function classify(state, proc) {
  const r = state.result;
  const out = { status: 'failed', reason: 'error', reply: REPLIES.error, error: null, limitHit: null, loginWarning: loginWarningOf(proc.stderr), loginExpired: false };

  if (proc.timedOut) return { ...out, reason: 'timeout', reply: REPLIES.timeout, error: 'killed at the time limit' };
  if (proc.overflow) return { ...out, error: proc.overflow === 'output too large' ? 'killed: output too large' : 'killed: output line too large' };
  // A run that hit a quota or throttle earlier but then finished is a success.
  if (r && r.subtype === 'success' && !r.is_error && proc.exitCode === 0) {
    return { ...out, status: 'succeeded', reason: null, reply: String(r.result ?? '').trim() || '(no reply)' };
  }
  if (r?.subtype === 'error_max_turns') return { ...out, reason: 'max_turns', reply: REPLIES.max_turns, error: 'reached --max-turns' };

  const said = failureText(r, proc.stderr);
  if (SANDBOX_RE.test(said)) {
    return { ...out, reason: 'sandbox_unavailable', reply: REPLIES.sandbox_unavailable, error: 'Claude Code sandbox unavailable (needs bubblewrap and socat)' };
  }
  const limit = LIMIT_RE.exec(said);
  if (state.quotaRejected || limit) {
    const epoch = EPOCH_RE.exec(said);
    const resetsAtSec = state.quotaRejected?.resetsAt ?? (epoch ? epochSeconds(epoch[1]) : null);
    const limitHit = {
      kind: state.quotaRejected?.rateLimitType ?? (limit ? (limit[1] ?? limit[2]).toLowerCase() : 'usage'),
      resetsAt: resetsAtSec ? new Date(resetsAtSec * 1000).toISOString() : null,
      resetText: resetsAtSec ? null : resetTextOf(said),
    };
    const when = limitHit.resetsAt ? ` It resets at ${limitHit.resetsAt.slice(11, 16)} UTC.` : limitHit.resetText ? ` It resets ${limitHit.resetText}.` : '';
    return { ...out, reason: 'usage_limit', reply: REPLIES.usage_limit + when, limitHit, error: 'usage limit reached' };
  }
  if (credentialRejected(state, proc.stderr)) {
    return { ...out, reason: 'login_expired', reply: REPLIES.login_expired, loginExpired: true, error: 'Claude login expired or not accepted' };
  }
  if (state.throttled) return { ...out, reason: 'throttled', reply: REPLIES.throttled, error: 'Claude API throttled the run (429/overloaded)' };
  const error = r
    ? `Claude Code ended the run with ${word(r.subtype) ?? 'an unknown result'}${r.is_error ? ' (is_error)' : ''}`
    : `claude exited with ${proc.signal ? `signal ${word(proc.signal)}` : `code ${num(proc.exitCode)}`} and no result`;
  return { ...out, error };
}

/** Claude Code's "login expires soon" warning, from stderr only, as bounded fields. */
function loginWarningOf(stderr) {
  const m = WARNING_RE.exec(stderr ?? '');
  if (!m) return null;
  return m[1] ? { expiresIn: `${Number(m[1])} ${m[2].toLowerCase()}${Number(m[1]) === 1 ? '' : 's'}` } : { expiresIn: null };
}

export function usageOf(r) {
  const u = r?.usage ?? {};
  const n = (x) => (Number.isFinite(x) ? x : 0);
  return {
    inputTokens: n(u.input_tokens),
    outputTokens: n(u.output_tokens),
    cacheReadTokens: n(u.cache_read_input_tokens),
    cacheCreationTokens: n(u.cache_creation_input_tokens),
    costUsd: Number.isFinite(r?.total_cost_usd) ? r.total_cost_usd : null,
  };
}

export function denialsOf(r) {
  return Array.isArray(r?.permission_denials)
    ? r.permission_denials.slice(0, 200).map((d) => ({ tool: word(d?.tool_name, 120), toolUseId: word(d?.tool_use_id, 80) }))
    : [];
}
