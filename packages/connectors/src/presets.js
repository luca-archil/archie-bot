// Well-known tools the Tools page offers as one-click picks. A pick only fills in the form: the address goes through
// the same toolUrl check as a typed one, so this list widens nothing. Every address is the one the company's own docs
// give (link above each). how says what worked when we checked the tool's public sign-in details:
// sign_in: it lets new apps register and says where you come back from, as archie's sign-in requires (sign-in.js);
// key: it doesn't, and it takes a key or token from its settings instead, sent as a bearer token. key says where to make one.
// open: it asks for neither.
// app: it only takes apps it knows, and a person can make one of their own there (own-app.js). make: where; the page says how.
// does: what bots can do with it, on the same form.
// personal: for somebody's own life rather than their work; the page lists those apart. Todoist and Readwise are left out of
// them: their sign-in doesn't say where you come back from, and their docs promise no key for their MCP server.
// Left out, because they let only apps they approved in advance sign in and take no key archie can use: Asana,
// HubSpot, Box, Figma, Canva, Slack, Vercel, Webflow, Netlify.

/** @type {ReadonlyArray<Readonly<{ name: string, label: string, url: string, how: 'sign_in' | 'key' | 'open' | 'app', key?: string, make?: string, does?: string, personal?: true }>>} */
export const PRESETS = Object.freeze([
  // https://linear.app/docs/mcp
  { name: 'linear', label: 'Linear', url: 'https://mcp.linear.app/mcp', how: 'sign_in' },
  // https://developers.notion.com/guides/mcp/get-started-with-mcp
  { name: 'notion', label: 'Notion', url: 'https://mcp.notion.com/mcp', how: 'sign_in' },
  // https://mcp.sentry.dev/ (where docs.sentry.io/product/sentry-mcp/ leads)
  { name: 'sentry', label: 'Sentry', url: 'https://mcp.sentry.dev/mcp', how: 'sign_in' },
  // https://developer.monday.com/api-reference/docs/integrate-with-monday-mcp
  { name: 'monday', label: 'monday.com', url: 'https://mcp.monday.com/mcp', how: 'sign_in' },
  // https://developers.cloudflare.com/agents/model-context-protocol/mcp-servers-for-cloudflare/
  { name: 'cloudflare', label: 'Cloudflare', url: 'https://mcp.cloudflare.com/mcp', how: 'sign_in' },
  // https://supabase.com/docs/guides/getting-started/mcp
  { name: 'supabase', label: 'Supabase', url: 'https://mcp.supabase.com/mcp', how: 'sign_in' },
  // https://docs.honeycomb.io/integrations/mcp/configuration-guide (EU accounts can enter https://mcp.eu1.honeycomb.io/mcp)
  { name: 'honeycomb', label: 'Honeycomb', url: 'https://mcp.honeycomb.io/mcp', how: 'sign_in' },
  // https://github.com/exa-labs/exa-mcp-server#authentication
  { name: 'exa', label: 'Exa', url: 'https://mcp.exa.ai/mcp/oauth', how: 'sign_in' },
  // https://docs.github.com/en/copilot/how-tos/provide-context/use-mcp/set-up-the-github-mcp-server
  { name: 'github', label: 'GitHub', url: 'https://api.githubcopilot.com/mcp/', how: 'key',
    key: 'A personal access token: on GitHub, Settings, Developer settings, Personal access tokens. Make a fine-grained one for only the repositories your bots need, with read-only access to Issues and Pull requests. Your bots can only read those two, whatever the token allows.' },
  // https://docs.stripe.com/mcp
  { name: 'stripe', label: 'Stripe', url: 'https://mcp.stripe.com', how: 'key',
    key: 'A restricted API key made for agents, in the Stripe Dashboard under Developers, API keys. Not your secret key: Stripe refuses those here.' },
  // https://developers.intercom.com/docs/guides/mcp
  { name: 'intercom', label: 'Intercom', url: 'https://mcp.intercom.com/mcp', how: 'key',
    key: 'An access token from the Intercom Developer Hub: make an app there, then copy its access token. For a workspace in the EU, change the address to https://mcp.eu.intercom.com/mcp.' },
  // https://posthog.com/docs/model-context-protocol
  { name: 'posthog', label: 'PostHog', url: 'https://mcp.posthog.com/mcp', how: 'key',
    key: 'A personal API key with the MCP Server preset: in PostHog, Settings, Personal API keys.' },
  // https://help.ticktick.com/articles/7438129581631995904
  { name: 'ticktick', label: 'TickTick (to-dos)', url: 'https://mcp.ticktick.com', how: 'sign_in', personal: true },
  // https://www.fastmail.help/hc/en-us/articles/15869557281295-Connecting-AI-tools-via-Fastmail-s-MCP-server
  { name: 'fastmail', label: 'Fastmail (email and calendar)', url: 'https://api.fastmail.com/mcp', how: 'sign_in', personal: true },
  // https://developers.google.com/workspace/calendar/api/guides/configure-mcp-server
  { name: 'google-calendar', label: 'Google Calendar (your events)', url: 'https://calendarmcp.googleapis.com/mcp/v1', how: 'app', personal: true,
    make: 'https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=web&isAgent=true',
    does: 'Your bots can only read: see your calendars and events, search them and find a free time. They can’t add, change or delete anything.' },
  // https://developers.google.com/workspace/gmail/api/guides/configure-mcp-server. The same app as for the calendar does.
  { name: 'gmail', label: 'Gmail (your email)', url: 'https://gmailmcp.googleapis.com/mcp/v1', how: 'app', personal: true,
    make: 'https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=web&isAgent=true',
    does: 'Your bots can only read, and only when you alone see the answer. They ask before each search and each conversation. What they open goes to the AI, sign-in codes in it too. A mail can try to trick them, and web searches and everyday look-ups like Wikipedia don’t ask first, so text from your mail could end up in one.' },
  // https://docs.granola.ai/help-center/sharing/integrations/mcp
  { name: 'granola', label: 'Granola (meeting notes)', url: 'https://mcp.granola.ai/mcp', how: 'sign_in', personal: true },
  // https://docs.mem.ai/mcp/setup
  { name: 'mem', label: 'Mem (notes)', url: 'https://mcp.mem.ai/mcp', how: 'sign_in', personal: true },
  // https://help.raindrop.io/integrations/mcp
  { name: 'raindrop', label: 'Raindrop.io (bookmarks)', url: 'https://api.raindrop.io/rest/v2/ai/mcp', how: 'key', personal: true,
    key: 'A test token: in Raindrop.io, Settings, Integrations, For Developers, create an app, then Create test token. It opens your whole Raindrop.io account.' },
  // https://www.kiwi.com/en/pages/mcp/
  { name: 'kiwi', label: 'Kiwi.com (flights)', url: 'https://mcp.kiwi.com', how: 'open', personal: true },
  // https://mcp.trivago.com/
  { name: 'trivago', label: 'trivago (hotels)', url: 'https://mcp.trivago.com/mcp', how: 'open', personal: true },
].map(Object.freeze));
