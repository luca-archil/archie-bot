// Signing a user's sandbox in to Claude, and checking that it works (plan step 5). The login itself is Claude
// Code's: it runs Anthropic's flow and writes ~/.claude on the home disk. Nothing here reads that folder;
// one thing does, for replies to people who aren't the owner: guest.js.
import { classify, createStreamState, credentialRejected } from '@archie/runtime-cc';
import { GUEST } from './names.js';

const HOME = [`HOME=${GUEST.home}`, 'DISABLE_AUTOUPDATER=1'];

/** The only command a person's terminal runs. Not a shell: when it ends, the terminal closes. */
export const LOGIN_ARGV = Object.freeze(['env', ...HOME, 'TERM=xterm-256color', 'claude', 'auth', 'login', '--claudeai']);

/** One short reply with no tools, settings, MCP servers or saved session. stdin is closed so it doesn't wait for it. */
export const CHECK_ARGV = Object.freeze([...HOME, 'sh', '-c', 'exec "$@" </dev/null', 'sh',
  'claude', '-p', 'Reply with the single word: ok', '--output-format', 'stream-json', '--verbose', '--max-turns', '1', '--tools', '',
  '--setting-sources', '', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence']);

/** What the sandbox sees instead of a user's own API key. */
export const KEY_PLACEHOLDER = 'set-by-archie-at-egress';
const API_HOST = 'api.anthropic.com';

/** The policy with the user's key added to requests to Anthropic's API on their way out; unchanged without one. */
export function networkWithKey(network, key) {
  if (!key) return network;
  if (!network?.egress?.allow?.includes(API_HOST)) throw new Error(`an own API key needs an egress policy that allows ${API_HOST}`);
  return {
    ...network,
    egress: {
      ...network.egress,
      allow: network.egress.allow.map((t) => (t === API_HOST ? { target: t, transform: { headers: { 'x-api-key': key } } } : t)),
    },
  };
}

/**
 * ok: Claude answered. Otherwise reason is one of
 *   not_signed_in, key_rejected   sign in (again), or enter another key
 *   usage_limit                   signed in, but out of quota for now
 *   busy                          Claude can't answer right now; says nothing about the sign-in
 *   refused                       Claude said no for another reason, e.g. a plan without Claude Code; see detail
 *   error                         no usable answer
 * detail is Claude Code's own message. It is for the user's page only: don't store or log it.
 */
export function readCheck({ stdout, exitCode, ownKey }) {
  const state = createStreamState();
  for (const line of stdout.split('\n')) if (line.trim()) state.push(line);
  const { status, reason } = classify(state, { exitCode, signal: null, timedOut: false, overflow: null, stderr: '' });
  if (status === 'succeeded') return { ok: true, reason: null, detail: null };
  // A rejection counts even next to a usage limit: the limit doesn't show that this login or key works.
  if (credentialRejected(state)) return { ok: false, reason: ownKey ? 'key_rejected' : 'not_signed_in', detail: null };
  if (reason === 'usage_limit') return { ok: false, reason: 'usage_limit', detail: null };
  if (reason === 'throttled') return { ok: false, reason: 'busy', detail: null };
  const said = state.result?.is_error && typeof state.result.result === 'string' ? state.result.result : '';
  const detail = said.replace(/[^\P{C}\n]/gu, '').trim().slice(0, 300);
  return detail ? { ok: false, reason: 'refused', detail } : { ok: false, reason: 'error', detail: null };
}
