// Sign-ins that take no app they don't know, where a person can make an app of their own instead: they give its ID and secret on the private
// page, and it only ever signs in themselves. Everything about the sign-in is written down here and nothing of it is asked for: Google's
// calendar server greets anyone without a key, so asking it would look as if it needed none.
import { ToolError } from './address.js';

const CALENDAR = 'https://www.googleapis.com/auth/calendar';
/** @type {Readonly<Record<string, Readonly<{ url: string, issuer: string, says: true, authorize: string, token: string, scopes: readonly string[], resource: null, more: Readonly<Record<string, string>>, id: RegExp }>>>} */
const OWN_APPS = Object.freeze({
  // The address, and the scopes each call needs: https://developers.google.com/workspace/calendar/api/guides/configure-mcp-server and the calls'
  // pages under it. These three only read. Where to sign in, and that it says so when they come back: https://accounts.google.com/.well-known/openid-configuration.
  // more: a refresh token is only given for offline, and a second time only if they are asked again (same guide, "Repeated hourly sign-in prompts").
  'calendarmcp.googleapis.com': Object.freeze({
    url: 'https://calendarmcp.googleapis.com/mcp/v1', // no other address there
    issuer: 'https://accounts.google.com', says: true, authorize: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token',
    scopes: Object.freeze([`${CALENDAR}.calendarlist.readonly`, `${CALENDAR}.events.readonly`, `${CALENDAR}.events.freebusy`]),
    resource: null, // Google's own pages don't have it
    more: Object.freeze({ access_type: 'offline', prompt: 'consent' }),
    id: /^[\w-]{6,200}\.apps\.googleusercontent\.com$/,
  }),
});

/** How to sign in at this host with an app of their own, or null: it is asked as any other tool. */
export const ownAppOf = (host) => (Object.hasOwn(OWN_APPS, host) ? OWN_APPS[host] : null);

/** The app's ID as they pasted it. It isn't secret: it is in the address of the sign-in. */
export function appId(app, text) {
  const id = String(text ?? '').trim();
  if (!app.id.test(id)) throw new ToolError('bad_app_id', "That doesn't look like a client ID. Google's end in .apps.googleusercontent.com.");
  return id;
}
