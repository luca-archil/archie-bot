// Tools archie holds to a fixed list of calls, by address. The person's key may allow more: these are the only ones a bot is told of or can
// make, whatever the tool says about itself. That is only sure where every call passes through archie, so without the relay such a tool is off.

/** @type {Readonly<Record<string, Readonly<{ calls: readonly string[], headers: Readonly<Record<string, string>>, no: string }>>>} */
const LIMITS = Object.freeze({
  // Names: https://github.com/github/github-mcp-server#tools (Issues, Pull Requests). The headers ask GitHub's server for the same, as a second
  // lock (docs/remote-server.md there): read-only there wins over everything else. X-MCP-Tools isn't used: one renamed tool would fail them all.
  'api.githubcopilot.com': Object.freeze({
    calls: Object.freeze(['issue_read', 'list_issues', 'search_issues', 'pull_request_read', 'list_pull_requests', 'search_pull_requests']),
    headers: Object.freeze({ 'x-mcp-readonly': 'true', 'x-mcp-toolsets': 'issues,pull_requests' }),
    no: "archie only lets bots read issues and pull requests on GitHub. Nothing was sent.",
  }),
});

/** What a tool at this host is held to, or null. */
export const limitOf = (host) => (Object.hasOwn(LIMITS, host) ? LIMITS[host] : null);
