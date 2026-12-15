// Reading `claude -p --output-format stream-json --verbose` and turning its end into one outcome.
// Only the final `result` event, the exit status and Claude Code's own error messages decide the
// outcome; text the model wrote along the way never does.

/** Collects what a run needs from the stream, one line at a time. */
export function createStreamState() {
  return {
    sessionId: null,
    model: null,
    result: null,
    authFailed: false,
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
        this.sessionId = event.session_id ?? this.sessionId;
        this.model = event.model ?? this.model;
      } else if (event.type === 'system' && event.subtype === 'api_retry' && event.error === 'authentication_failed') {
        this.authFailed = true;
      } else if (event.type === 'assistant' && Array.isArray(event.message?.content) && !event.parent_tool_use_id) {
        for (const block of event.message.content) if (block?.type === 'text' && block.text) texts.push(block.text);
      } else if (event.type === 'result') {
        this.result = event;
        this.sessionId = event.session_id ?? this.sessionId;
      }
      return { event, texts };
    },
  };
}

export const REPLIES = Object.freeze({
  max_turns: 'I hit my step limit before finishing. Ask me to pick it up again if you still need it.',
  timeout: 'I ran out of time on this one before finishing. Ask me to pick it up again if you still need it.',
  usage_limit: "Your Claude plan's usage limit is reached, so I can't work on this right now.",
  login_expired: "Your Claude sign-in has expired. Sign in again and I'll pick things back up.",
  error: 'Something went wrong on my side and I could not finish this.',
});

// Claude Code's messages (code.claude.com/docs/en/errors). Matched only in the result and on stderr.
const WARNING_RE = /your login expires in [^·\n]{1,40}|warning: this sign-in[^\n]{0,200}/i;
const LOGIN_RE =
  /login expired|login reached its time limit|please run \/login|claude login not accepted|oauth token (?:has )?(?:expired|revoked)|claude\.ai login expired|invalid api key|invalid authentication credentials|not logged in/i;
const LIMIT_RE = /(?:you've|you have) hit your (session|weekly|opus|usage) limit|(usage) limit reached/i;
const EPOCH_RE = /limit reached\|(\d{9,11})\b/i;
const RESET_RE = /\bresets? (?:at |on |in )?([^\n·|.]{1,60})/i;

/**
 * @param {ReturnType<typeof createStreamState>} state
 * @param {{ exitCode: number|null, signal: string|null, timedOut: boolean, overflow: string|null, stderr: string }} proc
 */
export function classify(state, proc) {
  const r = state.result;
  const warnMatch = WARNING_RE.exec(proc.stderr) ?? WARNING_RE.exec(String(r?.result ?? ''));
  const loginWarning = warnMatch ? warnMatch[0].trim().slice(0, 200) : null;
  const out = { status: 'failed', reason: 'error', reply: REPLIES.error, error: null, limitHit: null, loginWarning, loginExpired: false };

  if (proc.timedOut) return { ...out, reason: 'timeout', reply: REPLIES.timeout, error: 'killed at the time limit' };
  if (proc.overflow) return { ...out, error: `killed: ${proc.overflow}` };
  if (r && r.subtype === 'success' && !r.is_error && proc.exitCode === 0) {
    return { ...out, status: 'succeeded', reason: null, reply: String(r.result ?? '').trim() || '(no reply)' };
  }
  if (r?.subtype === 'error_max_turns') return { ...out, reason: 'max_turns', reply: REPLIES.max_turns, error: 'reached --max-turns' };

  // The warning says "run /login to renew"; take it out before looking for a failed login.
  const said = [r?.result, ...(Array.isArray(r?.errors) ? r.errors : []), proc.stderr]
    .filter((x) => typeof x === 'string')
    .join('\n')
    .replace(WARNING_RE, '');
  const limit = LIMIT_RE.exec(said);
  if (limit) {
    const epoch = EPOCH_RE.exec(said);
    const reset = RESET_RE.exec(said);
    const limitHit = {
      kind: (limit[1] ?? limit[2]).toLowerCase(),
      resetsAt: epoch ? new Date(Number(epoch[1]) * 1000).toISOString() : null,
      resetText: reset ? reset[1].trim() : null,
    };
    const when = limitHit.resetText ? ` It resets ${limitHit.resetText}.` : '';
    return { ...out, reason: 'usage_limit', reply: REPLIES.usage_limit + when, limitHit, error: 'usage limit reached' };
  }
  if (state.authFailed || LOGIN_RE.test(said)) {
    return { ...out, reason: 'login_expired', reply: REPLIES.login_expired, loginExpired: true, error: 'Claude login expired or not accepted' };
  }
  // Other failures: Claude Code's own error list, never stderr (kept out of logs).
  const detail = r
    ? (Array.isArray(r.errors) && r.errors.length ? r.errors.join('; ') : `${r.subtype ?? 'result'}${r.is_error ? ' (is_error)' : ''}`)
    : `claude exited with ${proc.signal ? `signal ${proc.signal}` : `code ${proc.exitCode}`} and no result`;
  return { ...out, error: String(detail).slice(0, 500) };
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
