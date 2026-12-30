# @archie/web

archie web (plan step 5): connect a chat account, sign in to Claude on your own machine, make a first bot.

```
DM with a link  →  /#connect=…  →  Slack or Discord sign-in  →  machine (disks + sandbox)
                →  terminal running `claude auth login`, or an own API key  →  check  →  first bot
```

```js
import { createConnectLink } from '@archie/web';   // for the gateway: send it in a DM to that person only
const url = await createConnectLink(db, { origin, surface: 'slack', workspaceId, externalUserId });
```

| File | What |
|---|---|
| `src/access.js` | connect links, OAuth states, sessions (only hashes are stored) |
| `src/owner.js` | the owner's sign-in without a link, off unless `ARCHIE_SIGN_IN` is `on` |
| `src/accounts.js` | a person's own chat accounts: which there are, which can be added, disconnecting one |
| `src/api/search.js`, `public/search.js` | "Search": what someone said with their bots, in what is kept anyway |
| `src/page-chat.js`, `src/api/chat.js` | the owner's chat with their bots on this page, off unless `ARCHIE_PAGE_CHAT` is `on`: the surface the gateway and worker use, and what the page asks |
| `src/api/feed.js`, `public/feed.js` | "What they did": the bots' last 7 days, read from what is kept anyway |
| `src/phone.js`, `src/api/phone.js`, `public/phone.js`, `public/push.js` | notifications in a browser: its address is kept with its sign-in; `push.js` runs there without the page. The worker sends them (`apps/worker/src/steps/push.js`) |
| `src/oauth.js` | asks Slack or Discord who is at the browser; the token is dropped right after |
| `src/onboarding.js` | the steps, one at a time per user; the hard gate; what is stored about Claude |
| `src/vault.js` | users' own API keys, sealed in a file |
| `src/server.js` | HTTP, the terminal websocket, security headers |
| `public/` | the page |

## Guarantees and how they're tested (`test/web.test.js`)

| Guarantee | Test |
|---|---|
| What is typed, printed or pasted, links, sessions, OAuth codes and tokens, and API keys are in no table and no log line | the first test: the whole flow, then a search through every table and all output |
| A link works once, only for its account, only in the browser that started | "a link works once…" |
| Another site can't use the session, for requests or the terminal | "other sites and people…" |
| No sign-in, check or key unless the person's own sandbox was made from the image that passed the gate. One from another image has to be replaced first; disks and bots stay | both "hard gate…" tests, `claude-login.test.js` |
| One terminal per user; it ends with the page, its web session (also while starting) or the limits (10 minutes, 256 KB typed, 4 MB printed). A session ended by another server is noticed within 20 seconds | both "terminal…" tests, `packages/provision/test/claude-login.test.js` |
| Plan tokens aren't accepted as keys; a new key reaches the vault only after Claude has answered with it, and a key it would replace stays in use until then; removing one clears the vault and the egress policy, and until that is confirmed Claude isn't used there | "own API key…" |

Log lines are fixed words, a user id and an error's class. Never log an error's message here: it can quote what was sent.

## Settings

`.env.example` lists them. Secrets (`ARCHIL_API_KEY`, `SLACK_CLIENT_SECRET`, `DISCORD_CLIENT_SECRET`,
`ARCHIE_VAULT_KEY`) come from the environment, and whatever is unset turns off only what needs it.

## Not proven yet

- The tests run on fakes: they use no real Slack or Discord app, sandbox or Claude login. Whether `claude auth
  login` behaves on Archil's terminal, and whether an egress header replaces the placeholder key, needs the real thing.
- Archil's proxy decrypts traffic to `api.anthropic.com` in every user's sandbox already (`drain_on_pause` in the
  default policy), and adds the key there for users with their own.
- The terminal's bytes are readable in this server's memory while they pass, and on Archil's side. We don't know whether
  Archil keeps any of them, or who there could see them. Find out before real logins.
- A sign-in or check is on record before it starts, so after a crash the next bot run or change ends it first. While
  it is open, workers in other processes wait for it.
