# archie user guide

archie gives you personal bots you talk to in Slack (and Discord). A bot sleeps until you message it, does the work,
then goes back to sleep. Each bot keeps its own memory and files.

This guide covers what you do as a person using archie. If you run the service, see
[operator-runbook.md](operator-runbook.md). For how it is built, see [architecture.md](architecture.md).

> **What is switched on.** This guide describes what the code on main does. Which features are live depends on the
> release your operator has made. If a command below says archie isn't open yet, or a feature is missing, ask your
> operator which release is running.

## 1. Get started in Slack

archie is invite only. Your operator adds your Slack account to the allowed list first.

1. Send archie a direct message. If you are allowed and have no account yet, archie replies with a **one-time
   connect link**. It works once, for 15 minutes, and only for your Slack account.
2. Open the link and **sign in with Slack**. A two-hour session starts.
3. **Sign in to Claude.** Choose one:
   - Sign in with your Claude account. A terminal on the page runs the sign-in in your own sandbox. It can run only
     that one command.
   - Or paste your own Anthropic API key. archie checks that it works before it saves it. Plan tokens
     (`claude setup-token`) are refused.
4. Make your first bot (section 2).

Links go only to your direct messages. Never paste a link you were sent in a public channel.

A second chat account (for example your Discord account) joins the same archie when you open a connect link made
for it in a browser that is signed in already. The page names the account and asks you to confirm.

## 2. Make and talk to a bot

Make a bot with a name and a job:

```
/archie new <name> "<what it should do>"
```

For example `/archie new shopper "Keep my shopping list."`. archie tells you in a direct message when it is ready.

Talk to a bot:

- **Direct message archie** and start with the bot's name: `shopper add milk`.
- If you have only one bot, you can leave the name off. If you have several and don't say which, archie asks.
- In a channel, mention archie in every message. A bot already working in a thread keeps that thread.
- archie posts one message that it edits while the bot works, then holds the reply. People only ever reach their
  own bots, also in someone else's thread.

Other bot commands:

| Command | What it does |
| --- | --- |
| `/archie list` | Lists your bots and says if one isn't ready yet. |
| `/archie delete <name>` | Asks first. Add `yes` to go ahead. It deletes the bot, everything it remembers and all its files. |
| `/archie sign-in` | Sends a link to sign in to Claude again. |
| `/archie delete-account` | Deletes your account. |

Each bot runs one message at a time, oldest first. Up to 20 messages can wait per person. If a bot is interrupted,
archie tells you it may have done only part of the work and does not repeat it. Send it again if you still need it.

## 3. Persona: name, personality, greeting, instructions

```
/archie edit <bot> <name|personality|greeting|instructions> "<new text>"
```

- **name** is the display name: plain letters, numbers and spaces, not starting with `archie`, and different from
  your other bots' names.
- **personality** and **greeting** can be cleared with `""` or `none`. A greeting is one line.
- **instructions** can't be empty.

archie says it is changing the bot and messages you when it is done. The bot reads the change from its next run. You can
also edit these on the bot's card on the web page, which also takes a picture.

## 4. Reactions

A bot may react to the message that started its run, the way a person would, with up to two emoji. They are
chosen from this list: thumbsup, heart, eyes, tada, white_check_mark, joy, thinking_face, raised_hands, pray, fire,
100, smile, muscle, rocket, sparkles. A reply that is only a reaction shows as just the emoji. You don't turn
this on or off; the bot decides when a reaction fits.

## 5. Schedules, tasks and watches

These are chat commands too. Each one has `list` and `pause|resume|delete`:

```
/archie schedule add <bot> daily 09:00 | <prompt>
/archie task add <bot> 2027-01-15T09:00-08:00 | <prompt>
/archie watch add <bot> <https://page> [minutes] | [prompt]
/archie <schedule|task|watch> list [bot]
/archie <schedule|task|watch> <pause|resume|delete> <id>
```

A schedule repeats, a task runs once at a set time, and a watch wakes the bot when the page you named changes.

## 6. What archie remembers about you

```
/archie memory                       what all your bots know about you
/archie forget <code or fact>        remove one of those facts
```

Your bots share this profile of you, so each one gets more useful over time.

## 7. Connect a tool and approve a tool call

**Connect a tool.** Type:

```
/archie connect
```

archie sends a private link, in a direct message only. It works once, for 15 minutes. On that page you pick a tool
(a preset such as Linear, Notion or GitHub, or your own MCP server address) and choose which of your bots may use it.
**Keys are never typed in chat.** They go on that page and are stored sealed.

A tool whose key can't be read back fails only that tool: your other tools and
bots keep working, and the bot tells you it needs you.

**Approve a tool call.** When a bot wants to use a tool, archie does not just send it. It posts a card in your direct
messages:

> *<bot> wants to use <tool> on <connection> (<address>). It will send: … Nothing is sent unless you press Allow, and
> only this once, in the next 10 minutes.*

- **Allow once** sends exactly the text shown on the card, once.
- **Decline** sends nothing.
- If you do nothing for 10 minutes, nothing is sent.
- Only you can press the buttons. A card that can't be shown whole and safely isn't sent: the call is refused instead.
- At most 5 calls can wait for you at a time (3 per bot).

After you press Allow the card says whether it was sent once, whether the tool answered with an error, or that archie
can't tell if it went through. In that last case, check the tool before you try again.

## 8. Own Discord app for a bot (when your operator has turned it on)

A bot can have its own Discord application, for direct messages from you only. Servers and channels stay with the
shared archie bot. If an app is unlinked and attached again, its token is pasted again.

## Staying safe

- archie never asks for a key in a chat message. If something asks, don't send it.
- A connect link works once. Don't forward it.
- Bot text is escaped, so it can't ping people or hide a link.
