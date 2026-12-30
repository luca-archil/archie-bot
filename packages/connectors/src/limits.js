// Tools archie holds to a fixed list of calls, by address. The person's key may allow more: these are the only ones a bot is told of or can
// make, whatever the tool says about itself. That is only sure where every call passes through archie, so without the relay such a tool is off.

const PAGE = '[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}';
// A page, database or saved view of Notion's own, by its id or by an address on Notion that ends in one. Its fetch takes more: what is found in
// connected apps, other people's public sites, and "memory".
const IN_NOTION = new RegExp(`^(?:(?:(?:collection|view)://)?${PAGE}|https://(?:(?:www\\.)?notion\\.(?:so|com)|app\\.notion\\.com)/(?:[\\w%.~-]+/)*(?:[\\w%.~-]*-)?${PAGE}(?:[?#][\\x21-\\x7e]*)?)$`, 'i');
const inNotion = (x) => typeof x === 'string' && IN_NOTION.test(x);
export const isObject = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
/** A day that exists, as 2026-01-31. */
const isDay = (x) => typeof x === 'string' && /^\d{4}-\d\d-\d\d$/.test(x) && !Number.isNaN(Date.parse(x)) && new Date(x).toISOString().startsWith(x);
/** A text of somebody else's for a card: one line, nothing in it that hides or reorders, and not long. */
export const line = (x, n) => (typeof x === 'string' ? [...x.replace(/[\p{C}\p{Zl}\p{Zp}\s]+/gu, ' ').trim()].slice(0, n).join('') : '');
/** A search in Gmail that would also look where thrown away mail is: one of those words as the place an operator names (all that follows, once a bracket opens),
 * or one of Gmail's own hidden labels (^). The same words in a subject or as text are an ordinary search. */
const inTrash = (q) => { const s = q.normalize('NFKC'); return s.includes('^')
  || [...s.matchAll(/\b(?:in|is|l|label)\s*:\s*((?:"[^"]*"?|[({].*|[^\s"({])+)/gis)].some(([, place]) => /trash|spam|anywhere|\bbin\b/i.test(place)); };
const isThread = (x) => typeof x === 'string' && /^[\w-]{1,64}$/.test(x);
/** What a tool found, from either form of its answer, or null. */
export const foundIn = (result) => {
  let found = result?.structuredContent;
  try { found ??= JSON.parse(result.content.find((c) => c?.type === 'text').text); } catch { return null; }
  return isObject(found) ? found : null;
};
/** Mail without what was thrown away: a conversation keeps its messages in trash, and the search only looks at one of them. Google leaves labelIds out of a message that has none.
 * Throws for a list that isn't as Google writes it: then nothing says what is in it. */
const kept = (messages) => {
  if (messages === undefined) return [];
  if (!Array.isArray(messages) || !messages.every((m) => isObject(m) && (m.labelIds === undefined || (Array.isArray(m.labelIds) && m.labelIds.every((l) => typeof l === 'string'))))) throw new TypeError('not a list of mail');
  return messages.filter((m) => !m.labelIds?.some((l) => ['TRASH', 'SPAM'].includes(l.toUpperCase())));
};
const only = (args, names) => Object.keys(args).every((k) => names.includes(k));

/**
 * calls: the calls that are left. asks: for some of them, whether what is asked is within it too. no: what the bot is told otherwise; openly: the same without the tool's name, where others can read its answer.
 * alone: only where its owner alone reads the answer. finds: a call that opens something by an id says nothing on a card, so it opens only what an earlier search of the same run
 * found, and the card says what that is. search, opens: the two calls; id: what is opened; of: what a search found, each id with words for the card; no: what the bot is told of any other id.
 * keeps: for some calls, what of the answer is passed on; it throws if that can't be told.
 * @type {Readonly<Record<string, Readonly<{ calls: readonly string[], alone?: true, keeps?: Readonly<Record<string, (found: any) => object>>, unsure?: string, finds?: Readonly<{ search: string, opens: string, id: (args: Record<string, unknown>) => unknown, of: (result: object) => [string, string][], no: string }>, asks?: Readonly<Record<string, (args: Record<string, unknown>) => boolean>>, headers: Readonly<Record<string, string>>, no: string, openly: string }>>>}
 */
const LIMITS = Object.freeze({
  // Names: https://github.com/github/github-mcp-server#tools (Issues, Pull Requests). The headers ask GitHub's server for the same, as a second
  // lock (docs/remote-server.md there): read-only there wins over everything else. X-MCP-Tools isn't used: one renamed tool would fail them all.
  'api.githubcopilot.com': Object.freeze({
    calls: Object.freeze(['issue_read', 'list_issues', 'search_issues', 'pull_request_read', 'list_pull_requests', 'search_pull_requests']),
    headers: Object.freeze({ 'x-mcp-readonly': 'true', 'x-mcp-toolsets': 'issues,pull_requests' }),
    no: "archie only lets bots read issues and pull requests on GitHub. Nothing was sent.",
    openly: "archie doesn't let bots make that call: only issues and pull requests can be read. Nothing was sent.",
  }),
  // Names and fields: https://developers.notion.com/guides/mcp/tools-faqs and the tools' own descriptions. Notion's sign-in can't be asked for
  // reading only, so this list is the one lock. Both calls take fields they don't name, so one that isn't here is refused.
  'mcp.notion.com': Object.freeze({
    calls: Object.freeze(['notion-search', 'notion-fetch']),
    asks: Object.freeze({
      // Not people (query_type "user"). And only with a day the pages were made after: on a connection an admin set up, a plain search covers
      // connected apps too, and one with an exact filter never does (tools-search-reference#search-notion there). This filter is on every plan.
      'notion-search': (a) => only(a, ['query', 'query_type', 'page_size', 'page_url', 'data_source_url', 'teamspace_id', 'filters', 'sort', 'max_highlight_length', 'workspace'])
        && [undefined, 'internal'].includes(a.query_type) && [a.page_url, a.data_source_url].every((x) => x === undefined || inNotion(x))
        && isObject(a.filters) && only(a.filters, ['content_status', 'created_by_user_ids', 'created_date_range', 'edited_by_user_ids', 'last_edited_date_range', 'teamspace_ids', 'title_only'])
        && isObject(a.filters.created_date_range) && only(a.filters.created_date_range, ['start_date', 'end_date']) && isDay(a.filters.created_date_range.start_date)
        && (a.filters.created_date_range.end_date === undefined || isDay(a.filters.created_date_range.end_date)),
      // The page itself, without its comments or a meeting's transcript.
      'notion-fetch': (a) => only(a, ['id', 'include_discussions', 'include_transcript', 'include_file_urls', 'workspace']) && inNotion(a.id)
        && [a.include_discussions, a.include_transcript, a.include_file_urls].every((x) => x === undefined || x === false),
    }),
    headers: Object.freeze({}),
    no: "archie only lets bots search Notion's pages and open one by its id or notion.so address, without comments or transcripts. A search needs filters.created_date_range.start_date (2000-01-01 covers every page), so that it stays in Notion. Nothing was sent.",
    openly: "archie doesn't let bots make that call: only pages can be searched, and opened by id, without comments or transcripts. A search needs filters.created_date_range.start_date (2000-01-01 covers every page). Nothing was sent.",
  }),
  // Names: https://developers.google.com/workspace/calendar/api/v3/reference/mcp. The second lock: the sign-in only asks to read (own-app.js).
  'calendarmcp.googleapis.com': Object.freeze({
    calls: Object.freeze(['list_calendars', 'list_events', 'get_event', 'search_events', 'suggest_time']),
    headers: Object.freeze({}),
    no: 'archie only lets bots read your Google Calendar: list calendars and events, open or search for an event, and find a free time. Nothing was sent.',
    openly: "archie doesn't let bots make that call: a calendar can only be read. Nothing was sent.",
  }),
  // Names, fields and what comes back: https://developers.google.com/workspace/gmail/api/reference/mcp. The sign-in only asks to read, here too. Mail holds
  // codes and links to sign in with, so more is held back than for the others: no drafts, nothing thrown away, no web page of a mail (it can hold what
  // nobody sees), and never where others read the answer. Google takes spam out itself.
  'gmailmcp.googleapis.com': Object.freeze({
    calls: Object.freeze(['search_threads', 'get_thread', 'list_labels']),
    alone: true,
    asks: Object.freeze({
      'search_threads': (a) => only(a, ['query', 'pageSize', 'pageToken', 'includeTrash', 'view'])
        && (a.query === undefined || (typeof a.query === 'string' && !inTrash(a.query))) && [undefined, false].includes(a.includeTrash)
        && (a.pageSize === undefined || (Number.isInteger(a.pageSize) && a.pageSize >= 1 && a.pageSize <= 50)) && ['undefined', 'string'].includes(typeof a.pageToken)
        && [undefined, 'THREAD_VIEW_MINIMAL', 'THREAD_VIEW_SUMMARY'].includes(a.view), // the others leave out the subject, which the next card needs
      'get_thread': (a) => only(a, ['threadId', 'messageFormat']) && isThread(a.threadId) && [undefined, 'PLAIN_TEXT', 'MINIMAL', 'METADATA_ONLY'].includes(a.messageFormat),
      'list_labels': (a) => only(a, []),
    }),
    keeps: Object.freeze({
      'search_threads': (found) => {
        if (found.threads !== undefined && !Array.isArray(found.threads)) throw new TypeError('not a list of conversations');
        return { ...found, threads: (found.threads ?? []).map((t) => ({ ...t, messages: kept(t?.messages) })).filter((t) => t.messages.length) };
      },
      'get_thread': (found) => { const messages = kept(found.messages); return { ...found, messages, messageCount: messages.length }; },
    }),
    unsure: "archie couldn't tell whether this answer holds mail from the trash, so it isn't passed on. Tell your user.",
    finds: Object.freeze({
      search: 'search_threads', opens: 'get_thread', id: (a) => a.threadId,
      of: (result) => {
        const found = foundIn(result);
        return (Array.isArray(found?.threads) ? found.threads : []).slice(0, 50).flatMap((t) => {
          const last = Array.isArray(t?.messages) ? t.messages.at(-1) : null;
          const from = line(last?.sender, 100);
          if (!isThread(t?.id) || !from) return []; // nothing to tell them by
          // Who first: the subject is the sender's own words, and could name somebody else.
          return [[t.id, `mail from ${from}${Number.isInteger(t.messageCount) && t.messageCount > 1 ? ` (${t.messageCount} messages)` : ''}, subject: ${line(last.subject, 120) || '(none)'}`]];
        });
      },
      no: 'archie only opens a conversation that a search_threads call in this same run found, so that the user can see which one it is. Search for it first. Nothing was sent.',
    }),
    headers: Object.freeze({}),
    no: "archie only lets bots read your Gmail: search_threads (with the subject in its view, and not in trash or spam), get_thread (as text, not FULL_CONTENT) and list_labels. Nothing was sent.",
    openly: 'archie only lets bots read mail where their owner alone reads the answer. Say only that your owner can ask you that in a direct message. Nothing was sent.',
  }),
});

/** What a tool at this host is held to, or null. */
export const limitOf = (host) => (Object.hasOwn(LIMITS, host) ? LIMITS[host] : null);
/** What a bot is given of an answer from a tool at this host. An answer it can't look through isn't passed on; what the tool says went wrong is. */
export function answerOf(host, name, result) {
  const limit = limitOf(host);
  const keep = limit?.keeps?.[name];
  if (!keep || result?.isError) return result;
  try {
    const structuredContent = keep(foundIn(result));
    return { content: [{ type: 'text', text: JSON.stringify(structuredContent) }], structuredContent };
  } catch { return { isError: true, content: [{ type: 'text', text: limit.unsure }] }; }
}
/** May this call go to a tool at this host? Asked before its owner is, when they change it, and once more of what is about to be sent. */
export function mayCall(host, name, args) {
  const limit = limitOf(host);
  return !limit || (limit.calls.includes(name) && (limit.asks?.[name]?.(args) ?? true));
}
