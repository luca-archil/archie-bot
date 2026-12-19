// Which addresses a tool may have. Its key is added to every request there, and the address is opened in the person's
// sandbox, so the ones archie itself depends on are never allowed.
import { isIP } from 'node:net';

/** Something to tell the person. code is for the page, message is plain words. */
export class ToolError extends Error {
  constructor(code, message) { super(message); this.name = 'ToolError'; this.code = code; }
}

const RESERVED = ['anthropic.com', 'claude.ai', 'claude.com', 'archil.com', 'github.com', 'githubusercontent.com', 'githubcopilot.com', 'ghcr.io'];
// Exact names under a reserved one that may still be a tool: GitHub's remote MCP server (docs.github.com, "Using the
// GitHub MCP Server"). Only this exact name, never a name under it or one that merely starts with it.
const TOOL_HOSTS = ['api.githubcopilot.com'];
const PRIVATE = ['localhost', 'local', 'internal', 'intranet', 'lan', 'home', 'corp', 'test', 'invalid', 'example', 'onion', 'arpa'];
const HOST = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/;
const under = (host, d) => host === d || host.endsWith(`.${d}`);

/** An https address on a public name, on the usual port. Throws a ToolError. @returns {URL} */
export function publicUrl(text) {
  let u;
  try { u = new URL(String(text ?? '').trim()); } catch { throw new ToolError('bad_address', "That isn't a web address."); }
  if (u.protocol !== 'https:') throw new ToolError('not_https', 'The address has to start with https://.');
  if (u.username || u.password) throw new ToolError('key_in_address', 'Put the key in the key field, not in the address.');
  if (u.port || isIP(u.hostname) || !HOST.test(u.hostname) || PRIVATE.some((d) => under(u.hostname, d))) {
    throw new ToolError('bad_address', 'That address can\'t be used. It has to be a public one, like https://mcp.linear.app/mcp.');
  }
  return u;
}

/**
 * A tool's name and address aren't secret: the page shows them and its bots see them. So the key can't be in either,
 * however it's written. A secret in an address without a key we can't recognise, except by its parameter's name (below).
 */
export function notInAddress(key, { name, url }) {
  let text = url.href;
  for (let i = 0; i < 4; i += 1) {
    if (`${name} ${text}`.toLowerCase().includes(key.toLowerCase())) throw new ToolError('key_in_address', 'Put the key in the key field, not in the address.');
    text = text.replace(/%([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
  }
}

/** @param {{ reserved?: string[] }} [o]  more names to refuse: archie's own address */
export function toolUrl(text, { reserved = [] } = {}) {
  const u = publicUrl(text);
  if (!TOOL_HOSTS.includes(u.hostname) && RESERVED.some((d) => under(u.hostname, d))) throw new ToolError('reserved_address', "That address is one archie uses itself, so it can't be a tool.");
  if (reserved.some((d) => under(u.hostname, d))) throw new ToolError('reserved_address', "That address is one archie uses itself, so it can't be a tool.");
  for (const k of u.searchParams.keys()) {
    if (/key|token|secret|password|auth/i.test(k)) throw new ToolError('key_in_address', 'Put the key in the key field, not in the address.');
  }
  if (u.href.length > 500) throw new ToolError('bad_address', 'That address is too long.');
  u.hash = '';
  return u;
}

export function toolName(text) {
  const name = String(text ?? '').trim().toLowerCase();
  if (!/^[a-z][a-z0-9-]{0,19}$/.test(name)) throw new ToolError('bad_name', 'A name is one short word, like linear or docs.');
  return name;
}

export function toolKey(text) {
  const key = String(text ?? '').trim();
  if (!/^[\x21-\x7e]{8,4000}$/.test(key)) throw new ToolError('bad_key', "That doesn't look like a key.");
  return key;
}
