// Interfaces that keep the core independent of chat surfaces and model providers.
// Implementations arrive in later steps (Provider: feat/runtime, Surface: feat/slack, feat/discord).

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
 * A model provider for the agent loop. Only Anthropic is planned for the MVP.
 * @typedef {object} Provider
 * @property {string} name
 * @property {(input: { system: string, messages: object[], tools: object[], budget: object }) => AsyncIterable<object>} run
 */
export const PROVIDER_METHODS = Object.freeze(['run']);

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
