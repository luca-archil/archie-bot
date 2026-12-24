# Run your own archie

From a clone to a bot that answers. The easiest way is Discord with archie on your own computer: it needs no public
address, and there are three keys to paste. Slack works too, but needs a public https address and seven values.

## What you need

- Linux, with git, and Node 22.19 or later. Other systems have not been tried.
- Docker, for the database. Or a Postgres of your own: put its address in `.env` as `DATABASE_URL=…` first.
- An [Archil](https://archil.com) account and an API key for it. Bots run there, and their files are kept there. Archil may charge for it.
- A Claude account, or an Anthropic API key. You sign in with it later, on archie's own page.

## 1. Set it up

```sh
git clone https://github.com/luca-archil/archie-bot.git
cd archie-bot
npm ci
npm run setup
```

Setup first asks whether you want Discord or Slack. Then it asks for one thing at a time, says where to find it, and checks
it with the service it is for:

| | You give it |
| --- | --- |
| Discord | bot token, client secret, Archil API key |
| Slack | archie's address, client ID, client secret, signing secret, bot token, your member ID, Archil API key |

For Discord you make the application yourself, in the
[developer portal](https://discord.com/developers/applications): **New Application**, then under **OAuth2** add the redirect
setup shows you. For Slack, setup gives you a link that makes the app with everything filled in.

Everything else is looked up or made for you: the ids, who may use archie (you), the database, and the key that saved API keys
are sealed with. (For Discord, setup asks whether the application's owner is you. If not, or if a team owns it, it asks for your user ID.)

At the end setup asks for a yes before it builds **the machine your bots run in** and checks, in your Archil account, that a bot can't
get at what isn't its own. That makes 1 image, 8 disks and 2 sandboxes. The sandboxes are stopped afterwards; the image and
the disks stay. Until this check has passed, archie answers but runs no bots.

This is for an Archil account of your own. If others use the account too, ask them first.

Slack confirms two of the secrets only in use: if archie doesn't answer, check the signing secret, and if signing in fails,
the client secret. `npm run setup -- slack` (or `discord`) checks again what is saved.

If something goes wrong, run `npm run setup` again. It asks only for what is still missing. The settings of a chat app are
saved together, once all of them fit.

## 2. Start it

```sh
npm start
```

This also brings the database up to date. It keeps running until you press Ctrl-C, and bots only answer while it runs.

After a restart of your computer, run `npm start` again. The database comes back by itself once Docker runs. If archie says that
no database answers, run `npm run db:up` first.

## 3. Get an answer

- **Discord:** open the invite link setup printed, add archie to a server you are in, and send archie a direct message.
- **Slack:** with archie running, open the app's **App Manifest** page and verify the request address if Slack asks. Then send archie a direct message.

archie answers with a link. Open it on the computer archie runs on (with Slack, anywhere), sign in, sign in to Claude, and make your first bot on
that page. Then write to archie again: the bot answers. On `http://localhost`, use Chrome or Firefox: Safari may not keep you signed in.

What bots can do is in the [user guide](user-guide.md).

## Good to know

- **`/archie` commands** need a public address. In Discord without one, `/archie` shows up but fails: use the web page.
  With one, put it in `.env` as `ARCHIE_WEB_URL=https://…`, add `https://…/auth/callback` as a redirect, start archie, and
  set `https://…/discord/interactions` as the application's Interactions Endpoint URL.
- **Another address for Slack:** change `ARCHIE_WEB_URL` in `.env`, and every address on the app's App Manifest page.
- **Both services:** `npm run setup -- slack` or `npm run setup -- discord` adds the other one.
- **More people:** add them to `ARCHIE_ALLOWED_PEOPLE` in `.env`, like `slack:U0123ABCD,discord:123456789012345678`, and start archie again. Their bots run in your Archil account.
- **Updating:** `git pull`, `npm ci`, `npm run setup -- --new-image`, `npm start`. The third builds and checks the bots' machine again, and is
  only needed when `runtime-cc/` or `packages/provision/` changed.
- **Your secrets** are in `.env`, and `.archie/keys.json` holds saved API keys, sealed with the key in `.env`. Only your user can read them. Keep both, and the
  database, if you move archie: one without the other can't be opened.
- **Other settings** are listed in [.env.example](../.env.example).
- **Who can reach it:** archie listens on this computer only, port 8080 (`ARCHIE_HOST` and `PORT` in `.env`). A tunnel or a web server
  on the same computer can pass requests on to it.
- **What this way of running does not do:** archie's programs all run as your user. The one that receives messages is not handed
  your other secrets, but someone who broke into it could read `.env`. For more than you and people you trust, run it on a
  computer or a user account that has nothing else on it.
