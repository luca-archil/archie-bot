// Interfaces that keep the core independent of chat surfaces and model providers.
// Provider is implemented in runtime/ (feat/runtime); Surface arrives with feat/slack and feat/discord.

/**
 * A chat surface adapter (Slack, Discord, later iMessage or an app).
 * @typedef {object} Surface
 * @property {string} name
 * @property {(req: object) => Promise<object|null>} receive   verify + normalize an incoming event (null = ignore)
 * @property {(target: object, text: string) => Promise<object>} reply   post into a thread or channel
 * @property {(target: object, chunk: string) => Promise<void>} [stream]  optional incremental reply
 * @property {(userRef: object, text: string) => Promise<object>} dm
 */
export const SURFACE_METHODS = Object.freeze(['receive', 'reply', 'dm']);

/**
 * A model provider: one model turn per call. The runtime owns the loop (tools, budgets, run logs),
 * so a new provider only translates between these neutral shapes and its own API.
 *
 * Neutral message: { role: 'user' | 'assistant', content: Block[], native?: { provider, content } }
 *   Block: { type: 'text', text } | { type: 'tool_call', id, name, input }
 *        | { type: 'tool_result', id, content: string, isError?: boolean }
 *   native: the provider's own content for an assistant turn, replayed verbatim to the same provider
 *           (e.g. Anthropic thinking blocks must come back unchanged).
 * Neutral tool: { name, description, inputSchema }  (JSON Schema)
 *
 * @typedef {object} Provider
 * @property {string} name
 * @property {(input: { system: string, messages: object[], tools: object[], signal?: AbortSignal }) => Promise<ProviderTurn>} step
 *   `signal` aborts when the run's time budget is up: cancel the request.
 */

/**
 * @typedef {object} ProviderTurn
 * @property {object[]} content     neutral blocks (text, tool_call)
 * @property {object} [native]      { provider, content } to store on the assistant message
 * @property {'end' | 'tool_use' | 'max_tokens' | 'refusal' | 'pause'} stopReason
 * @property {{ inputTokens: number, outputTokens: number, cacheReadTokens?: number, cacheWriteTokens?: number }} usage
 * @property {string} [model]       the model that answered (may differ after a server-side fallback)
 * @property {string} [detail]      e.g. a refusal category
 */
export const PROVIDER_METHODS = Object.freeze(['step']);

/**
 * Throws if `impl` lacks any of `methods`. Used by registries so a half-built adapter fails at startup.
 * @param {string} kind
 * @param {object} impl
 * @param {readonly string[]} methods
 */
export function assertImplements(kind, impl, methods) {
  if (!impl || typeof impl !== 'object') throw new TypeError(`${kind}: expected an object`);
  if (typeof impl.name !== 'string' || !impl.name) throw new TypeError(`${kind}: missing name`);
  const missing = methods.filter((m) => typeof impl[m] !== 'function');
  if (missing.length) throw new TypeError(`${kind} "${impl.name}": missing ${missing.join(', ')}`);
  return impl;
}
