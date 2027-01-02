// What a bot may do by itself when its owner lets it work on its own (packages/db/src/works-alone.js). For such a bot a call either goes at once, or is shown with a countdown, or asks as
// ever. Whatever isn't named here counts down when archie knows that it can be undone, and asks when it doesn't know that.
import { editableFields, FINAL_SENDS, READING } from '@archie/db';
import { forGood } from '../actions/index.js';

/** The only changes that go without a card: nobody else sees them, they carry no words and give nobody access. By service and call, each with the only fields it may have; anything else, also a field that is new to archie, counts down. */
export const AT_ONCE = Object.freeze({
  discord: Object.freeze({ create_dm: ['recipient_id'] }),
  slack: Object.freeze({
    'conversations.open': ['channel', 'users', 'return_im', 'prevent_creation'], 'conversations.close': ['channel'], 'conversations.mark': ['channel', 'ts'],
    'slackLists.download.start': ['list_id', 'include_archived', 'format', 'include_threads', 'include_attachments'],
  }),
});

/** In Discord or Slack, one or more changes on one card. @returns {'goes'|'counts'|null} null: it asks */
export function actsByItself(service, steps) {
  if (steps.some((s) => forGood(service, s.action, s.fields))) return steps.length === 1 && FINAL_SENDS.includes(steps[0].action) ? 'counts' : null;
  const quiet = (s) => Object.hasOwn(AT_ONCE[service], s.action) && Object.keys(s.fields ?? {}).every((k) => AT_ONCE[service][s.action].includes(k));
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
/** The calls of Linear's that only read, each by its name: one that isn't here asks. Nothing is taken from what a tool says about itself. */
const LINEAR_READS = Object.freeze(['get_issue', 'list_issues', 'list_comments', 'get_issue_status', 'list_issue_statuses', 'list_issue_labels', 'get_project', 'list_projects', 'list_project_labels',
  'get_milestone', 'list_milestones', 'get_initiative', 'list_initiatives', 'get_document', 'list_documents', 'list_cycles', 'get_team', 'list_teams', 'get_user', 'list_users']);

/** A connected tool's call. alone: does its owner alone read the answer? Where others do, what only reads is asked about as ever. @returns {'goes'|'counts'|null} null: it asks, as archie doesn't know what it does */
export function toolByItself({ host, url }, tool, args, alone) {
  if ((Object.hasOwn(READING, host) && READING[host].includes(tool)) || (url === 'https://mcp.linear.app/mcp' && LINEAR_READS.includes(tool))) return alone ? 'goes' : null;
  const not = Object.hasOwn(ADDS, url) && Object.hasOwn(ADDS[url], tool) ? ADDS[url][tool] : null;
  if (!alone && Object.hasOwn(args, 'id')) return null; // what comes back can be what was there before, and others would read it
  return not && editableFields(url, tool).length && !not.some((k) => Object.hasOwn(args, k)) ? 'counts' : null;
}
