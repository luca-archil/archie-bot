// What a bot may do by itself when its owner lets it work on its own (packages/db/src/works-alone.js). For such a bot a call either goes at once, or is shown with a countdown, or asks as
// ever. Whatever isn't named here counts down when archie knows that it can be undone, and asks when it doesn't know that.
import { editableFields, FINAL_SENDS, READING } from '@archie/db';
import { forGood } from '../actions/index.js';

/** Changes that say nothing to anybody and give nobody access, so there is nothing to stop in time. A function: only with these fields. */
export const AT_ONCE = Object.freeze({
  discord: Object.freeze({
    delete_pin: true, add_my_message_reaction: true, delete_my_message_reaction: true, trigger_typing_indicator: true, create_dm: true, join_thread: true, leave_thread: true,
    create_guild_channel: (f) => f.permission_overwrites === undefined, create_guild_role: true, delete_guild_member_role: true,
    remove_invite_target_user: true, bulk_remove_invite_target_users: true, update_guild_emoji: true, update_guild_sticker: true, update_guild_soundboard_sound: true,
  }),
  slack: Object.freeze({
    'pins.remove': true, 'reactions.add': true, 'reactions.remove': true, 'conversations.create': true, 'conversations.join': true, 'conversations.open': true,
    'conversations.close': true, 'conversations.mark': true, 'canvases.create': (f) => f.channel_id === undefined, 'canvases.access.delete': true, 'slackLists.create': true, 'slackLists.update': true,
    'slackLists.access.delete': true, 'slackLists.download.start': true, 'users.setPresence': true, 'workflows.triggers.permissions.remove': true,
  }),
});

/** In Discord or Slack, one or more changes on one card. @returns {'goes'|'counts'|null} null: it asks */
export function actsByItself(service, steps) {
  if (steps.some((s) => forGood(service, s.action, s.fields))) return steps.length === 1 && FINAL_SENDS.includes(steps[0].action) ? 'counts' : null;
  const quiet = (s) => { const is = Object.hasOwn(AT_ONCE[service], s.action) && AT_ONCE[service][s.action]; return typeof is === 'function' ? is(s.fields ?? {}) : is; };
  return steps.every(quiet) ? 'goes' : 'counts';
}

/** What adds something, by the tool's whole address, where that is known of its calls. With one of `not` it changes what is there, and the old words may be lost. */
const ADDS = Object.freeze({
  'https://mcp.linear.app/mcp': { save_issue: [], save_comment: ['id'], save_status_update: ['id'] }, // Linear keeps what an issue said before
  'https://mcp.monday.com/mcp': { create_update: [], create_item: [], create_doc: [], create_notification: [] },
  'https://mcp.intercom.com/mcp': { create_article: [], add_internal_note: [] },
  'https://mcp.sentry.dev/mcp': { add_issue_note: [] },
  'https://mcp.mem.ai/mcp': { create_note: [] },
});
/** Linear names what only reads like this. Nothing is taken from what a tool says about itself. */
const LINEAR_READS = /^(?:get|list|search)_[a-z_]+$/;

/** A connected tool's call. alone: does its owner alone read the answer? @returns {'goes'|'counts'|null} null: it asks, as archie doesn't know what it does */
export function toolByItself({ host, url }, tool, args, alone) {
  if ((Object.hasOwn(READING, host) && READING[host].includes(tool)) || (url === 'https://mcp.linear.app/mcp' && LINEAR_READS.test(tool))) return alone ? 'goes' : 'counts';
  const not = Object.hasOwn(ADDS, url) && Object.hasOwn(ADDS[url], tool) ? ADDS[url][tool] : null;
  return not && editableFields(url, tool).length && !not.some((k) => Object.hasOwn(args, k)) ? 'counts' : null;
}
