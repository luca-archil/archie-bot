// Tools archie holds to a fixed list of calls, by address. The person's key may allow more: these are the only ones a bot is told of or can
// make, whatever the tool says about itself. That is only sure where every call passes through archie, so without the relay such a tool is off.

const PAGE = '[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}';
// A page, database or saved view of Notion's own, by its id or by an address on Notion that ends in one. Its fetch takes more: what is found in
// connected apps, other people's public sites, and "memory".
const IN_NOTION = new RegExp(`^(?:(?:(?:collection|view)://)?${PAGE}|https://(?:(?:www\\.)?notion\\.(?:so|com)|app\\.notion\\.com)/(?:[\\w%.~-]+/)*(?:[\\w%.~-]*-)?${PAGE}(?:[?#][\\x21-\\x7e]*)?)$`, 'i');
const inNotion = (x) => typeof x === 'string' && IN_NOTION.test(x);
const isObject = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
/** A day that exists, as 2026-01-31. */
const isDay = (x) => typeof x === 'string' && /^\d{4}-\d\d-\d\d$/.test(x) && !Number.isNaN(Date.parse(x)) && new Date(x).toISOString().startsWith(x);
const only = (args, names) => Object.keys(args).every((k) => names.includes(k));

/**
 * calls: the calls that are left. asks: for some of them, whether what is asked is within it too. no: what the bot is told otherwise; openly: the same without the tool's name, where others can read its answer.
 * @type {Readonly<Record<string, Readonly<{ calls: readonly string[], asks?: Readonly<Record<string, (args: Record<string, unknown>) => boolean>>, headers: Readonly<Record<string, string>>, no: string, openly: string }>>>}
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
});

/** What a tool at this host is held to, or null. */
export const limitOf = (host) => (Object.hasOwn(LIMITS, host) ? LIMITS[host] : null);
/** May this call go to a tool at this host? Asked before its owner is, when they change it, and once more of what is about to be sent. */
export function mayCall(host, name, args) {
  const limit = limitOf(host);
  return !limit || (limit.calls.includes(name) && (limit.asks?.[name]?.(args) ?? true));
}
