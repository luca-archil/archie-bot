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
| No sign-in, check or key with an image that hasn't passed the gate | "hard gate…" |
| One terminal per user; it ends with the page, the session or the limits (10 minutes, 256 KB typed, 4 MB printed) | "terminal…", `packages/provision/test/claude-login.test.js` |
| Plan tokens aren't accepted as keys; a rejected key isn't kept; removing one clears the vault and the egress policy | "own API key…" |

Log lines are fixed words, a user id and an error's class. Never log an error's message here: it can quote what was sent.

## Settings

`.env.example` lists them. Secrets (`ARCHIL_API_KEY`, `SLACK_CLIENT_SECRET`, `DISCORD_CLIENT_SECRET`,
`ARCHIE_VAULT_KEY`) come from the environment, and whatever is unset turns off only what needs it.

## Not proven yet

- Everything runs on fakes: no real Slack or Discord app, sandbox or Claude login has been used. Whether `claude auth
  login` behaves on Archil's terminal, and whether an egress header replaces the placeholder key, needs the real thing.
- Archil's proxy decrypts traffic to `api.anthropic.com` in every user's sandbox already (`drain_on_pause` in the
  default policy), and adds the key there for users with their own.
- If this server dies while a sign-in is open, the sign-in process can live on in the user's sandbox for up to 11
  minutes, and a bot could run next to it. The lock between bots and sign-in is in-process until step 6.
- Deleting a user doesn't remove their vault entry yet (there is no delete flow).
