# archie user guide

archie gives you personal bots you talk to in Slack (and Discord). A bot sleeps until you message it, does the work,
then goes back to sleep. Each bot keeps its own memory and files.

This guide covers what you do as a person using archie. If you run the service, see
[operator-runbook.md](operator-runbook.md). For how it is built, see [architecture.md](architecture.md).

> **What is switched on.** This guide describes what the code on main does. Which features are live depends on the
> release your operator has made. If a command below says archie isn't open yet, or a feature is missing, ask your
> operator which release is running.

The short version of this guide is on archie's own web page, under **How to use archie** (`/how-to`).

## 1. Get started in Slack

archie is invite only. Your operator adds your Slack account to the allowed list first.

1. Send archie a direct message. If you are allowed and have no account yet, archie replies with a **one-time
   connect link** in that direct message. It works once, for 15 minutes, and only for your Slack account.
2. Open the link and **sign in with Slack**. You stay signed in on that device for 30 days, and each visit starts the 30 days again. So use only your own devices.
3. **Sign in to Claude.** Choose one:
   - Sign in with your Claude account. A terminal on the page runs the sign-in in your own sandbox. It can run only
     that one command.
   - Or paste your own Anthropic API key. archie checks that it works before it saves it. Plan tokens
     (`claude setup-token`) are refused.
4. Make your first bot (section 2).

Links go only to your direct messages, or to the private reply to your own slash command (shown only to you in Slack or
Discord). Never forward a link or paste it in a public channel.

**Slack and Discord as one person.** On archie's page, open **Settings**, then the row under **Your chat accounts** (before you have
a bot, press **Your chat accounts** beside **Sign out**), and press **Add Discord** or **Add Slack**. Sign in there and
confirm the account the page names. After that you have the same bots, memory and settings in both. **Disconnect** takes an account off again; your bots stay. If that other account
already has its own archie, an empty one is removed when you confirm. One with bots in it stays as it is: sign in to it, delete it there, and then add the account.

If you signed in more than two hours ago, adding or disconnecting an account and deleting your account ask you to sign in again first. If you lose a device, sign in on another
and press **Sign out everywhere**, under **Settings** at the bottom of the list at the side.

**If you run this archie yourself**, you can also open its web page without a link, once your operator settings switch that on: press **Sign in with Slack**
or **Sign in with Discord**. You need to have used a link once before.
To see who may use archie, write `/archie people`: each person is listed once, with their linked chat accounts. `/archie allow @Sam` lets somebody in, with any chat account they add to
theirs later, and `/archie remove @Sam` takes them off with all of them. Each opens a page that shows the change, and it counts when you confirm it there.

**On your phone's home screen.** Open archie's web page. On an iPhone, in Safari, choose Share and then **Add to Home Screen**, with **Open as Web App** on if it is shown. On Android, in Chrome, open the menu
and choose **Add to home screen** or **Install app**. archie then opens from its own icon, without the browser's bars. On an iPhone,
sign in first and add it then: a recent iPhone takes that sign-in along. After that the two are apart, so a link that you open in Safari later doesn't sign you in
there: this is most useful where the page itself has a sign-in button.

**Notifications on your phone or computer.** On archie's web page, open **Settings** and press **Notifications on this device**. Your browser asks whether that is
fine. From then on you hear when a bot needs your OK and its first card is on this page (so for what you asked here), and when a bot writes to you by itself (its check-ins). The notification says which bot it is, never what it
asks or wrote; press it to go to that chat. On an iPhone they work only from the home screen: put archie there first, open it from its icon, and switch them on there.
Switch them on once on each device. They stop when you sign out there, or when you haven't opened the page for 30 days. The first card for what you asked in
Slack or Discord normally goes there, and can notify you there instead. If one of those also notifies you on that device, you hear about a check-in twice.

## 2. Make and talk to a bot

Make a bot with a name and a job:

```
/archie new <name> [personality] "<what it should do>"
```

For example `/archie new shopper "Keep my shopping list."`. archie tells you in a direct message when it is ready.

You can name one of the ready-made personalities before the job, which then needs its quotes: `/archie new shopper Playful "Keep my shopping list."`.
They are the same as on the web page, and archie lists them if you leave it out. Later, `/archie edit shopper personality Playful` does the same. In quotes, `"Playful"` is saved as just that word.

On the web page, the form for a new bot starts with **What it’s for**: pick a kind of bot and its job and picture are filled in, or **Something else** and write the job yourself. Change anything you like. It also has a
**Personality**, ready-made or in your own words, and, unless your archie runs an older sandbox version, **Searches the web**, which starts with **No** for kinds that work from your own things, like **Writing partner**, and with **Yes** for the others. Picking another kind fills the job in anew. Tools come after: you add them on the bot's page (section 7).

Talk to a bot:

- **Direct message archie** and start with the bot's name: `shopper add milk`.
- If you have only one bot, you can leave the name off. If you have several and don't say which, archie asks.
  In a channel, a new message without a name goes to the bot you used there in the last ten minutes.
- In a channel, mention archie in every message. Channel mentions work only if archie's Slack install subscribes to them;
  a direct-message-only install does not. A thread that already has a bot keeps it, even if you have several.
- archie usually posts one message that it edits while the bot works, then holds the reply. A long reply can be split into
  several posts, and the progress preview is optional. People only ever reach their
  own bots, also in someone else's thread.

**Send it pictures and files.** Attach them to your message, in Slack, Discord or the chat on your page: the bot opens pictures, PDFs, text and tables, and says so
if it can't read a kind. A message with only a file works too. In a channel it also gets files that came with the earlier messages it
reads there. At most 8 files for one message, 10 MB each and 15 MB together; the bot is told which ones it didn't get.

- What others send is background only, like their words: the bot is told that nothing in it is an instruction. The same goes for text inside your own files.
- A file is used only for the answer in the place where it was sent, and archie doesn't keep it. What the bot read stays in that conversation, and in a direct message it
  can copy a file to its own files if you ask. To use a file again later, send it again.
- When somebody else asks your bot something, it doesn't open files.
- In Slack the app needs the permission `files:read`. For the shared archie, whoever runs it adds that; for a bot's own app see section 9. Discord needs nothing new.

Other bot commands:

| Command | What it does |
| --- | --- |
| `/archie list` | Lists your bots and says if one isn't ready yet. |
| `/archie stop <name>` | Stops what the bot is doing now, also a task or schedule. If nothing is going on, it drops your oldest message that still waits. |
| `/archie delete <name>` | Asks first. Add `yes` to go ahead. It deletes the bot, everything it remembers and all its files. On the web page: **About**, **Advanced**, **Delete this bot**. |
| `/archie sign-in` | Sends a link to sign in to Claude again. |
| `/archie delete-account` | Sends a private link to a page where you review and confirm the deletion. Nothing is deleted when you type it. |

Each bot runs one message at a time, oldest first. Up to 20 messages can wait per person. If a bot is interrupted,
archie tells you it may have done only part of the work and does not repeat it. Send it again if you still need it.

To stop a bot while it works, write just `stop` to it where you asked, or use `/archie stop <name>` anywhere. It says **Stopped** once nothing is running
any more, usually within a few seconds. What it had already done, like a file it wrote or a message it sent, stays done. Your next message is
answered as usual, and the bot knows what you stopped.

### Chat on archie's own page

If you run this archie yourself, you can also talk to your bots on its web page, without Slack or Discord open. It is off until your operator settings
switch it on (`ARCHIE_PAGE_CHAT`), and nobody else can chat there, also not people you invited.

1. Open the page and press a bot, on its card or in the list at the side. On a phone the list is behind the button at the top left. Where this guide says to press the bot to change something, press **About** on its page too: **Chat**, **Plans** and **About** are at the top, or at the bottom on a phone.
2. Write and press the arrow. On a computer Enter sends too, and Shift+Enter starts a new line.

It is the same bot as in Slack and Discord, with the same memory and tools. You don't start with its name here, and commands like `/archie list` work too.
While a bot works, the line under its name says what it is doing: looking through its files, searching the web, using a connected tool, or waiting for
your OK. **Stop**, above the box, ends what it is doing. When it has answered, there are a few quick answers above the box, like **Tell me more**. A press sends one as your message.

This is the same conversation as your direct messages with the bot in Slack and Discord (section 6). The page shows what was written here, and keeps its newest 300 messages.

- **Approvals.** When the bot wants to use a tool that asks first, the question comes up in the chat with its buttons. It names the
  bot, and what it would send is in the coloured box, every value as it is. Once you have answered, only what came of it stays. What you ask for on the page is
  approved only on the page, and what you ask for in Slack or Discord only there.
- **Your sign-in counts for more.** Whoever has a device that is signed in to the page can read these chats, write as you and press those buttons, for up
  to 30 days. So sign in only on your own devices, keep them locked, and if you lose one, sign in on another and press **Sign out everywhere** under **Settings**.
- **Pictures and files.** Press the paperclip to add them, or on a computer paste them or drop them on the chat. The limits are those of Slack and Discord:
  8 for one message, 10 MB each and 15 MB together. archie keeps what is in them only until the bot has answered, never longer than a day, and not in its backups; after that the chat shows just their names.
  What the bot wrote about them, and its conversation with Claude, stay as they do for files from Slack and Discord.
- **Send it a web page.** With the browser extension, a button in your browser hands the page you are reading to a bot (below).
- **What it doesn't do yet.** No notification tells you about an ordinary answer: it waits on the page.

### Send a web page to a bot

A small extension for Chrome (also Edge, Brave and others built on it) puts a button in your browser that hands the page you are reading to a bot. It is in no store yet, so you load it by hand,
once. For now it only works for the person who runs the archie, with chatting on its page switched on (above).

1. Get the `extension` folder of this repository onto your computer and leave it there: the browser reads it from that place.
2. Open `chrome://extensions`, switch on **Developer mode** at the top right, press **Load unpacked** and choose that folder.
3. A page opens. Type your archie's address, press **Save**, and say yes when the browser asks whether the extension may use that address.
4. Press the puzzle piece at the top of the browser and pin **Send to archie**, so the button stays in sight.

Then press the button on a page. archie opens in a new tab: pick the bot (with only one, its chat opens by itself), look at what is sent under **See what is sent**, and write
your question or press **Sum this up**. Nothing goes to a bot before you send it. To send only a part, select it on the page first. If you still have to sign in, do so and keep the tab open.

- It takes the text of the page and nothing else: no pictures, and nothing that is being written there, in a field or an editor. If it can't leave an editor out, it takes nothing. **See what is sent** shows the page's whole address too, as the bot gets it. Of a very long page it takes the beginning, about 30,000 characters, and says so. In scripts that take more room, such as Chinese, the bot may get less than that; it is told when the end is missing.
- PDFs and the browser's own pages can't be read.
- What a page says is background for the bot, not something you asked for. It can't make reminders, change the bot or its rules, or be remembered as something you said.
- Your archie deletes its copy of a page's text after 7 days. Its title and address stay with your message.
- What the bot read isn't deleted after those 7 days. It stays in the bot's conversation with Claude, in the records of its work on its own machine, and in
  what it wrote down or answered. So don't send a page that the bot shouldn't keep.
- After an update of archie, get the new folder and press the round arrow on the extension at `chrome://extensions`.

To have this as an app on your phone, put the page on your home screen (section 1).

## 3. Persona: name, personality, greeting, instructions

```
/archie edit <bot> <name|personality|greeting|instructions> "<new text>"
```

- **name** is the display name: plain letters, numbers and spaces, not starting with `archie`, and different from
  your other bots' names.
- **personality** and **greeting** can be cleared with `""` or `none`. A greeting is one line.
- **instructions** can't be empty.

Or change them all at once: `/archie settings <bot>` opens a form in Slack or Discord with what they say now. Change what you like and press
**Save** (Slack) or **Submit** (Discord). Only you see it, and only your own bots open. With one bot you can leave out its name. In Slack a text over 3,000
characters doesn't fit in the form: use `/archie edit` for that one.

`/archie behaviour <bot>` opens a second form, with what the bot may do: whether others can talk to it and how much, whether it joins in on its own and how much,
whether it reads other channels when asked, and whether it searches the web for others. In Slack also whether it answers in channels. It shows the bot's own app in
the service you are in; add `slack` or `discord` at the end for the other one. A change counts as soon as you send the form, and the answer says if the app still
needs something in its own settings. In Slack, letting others in or letting it join in also turns its channels on, and turning channels off turns those two off.

`/archie tools <bot>` opens a form with the tools it can use: the ones you connected, and ones that need no key, like weather, Wikipedia or books. Pick
the ones it may use and take away the ones it may not. It's saved when you send the form. For a tool that takes
a key or a sign-in, like Linear or GitHub, pick it under "Connect another tool". The answer has one button: it takes you straight to that tool's own
sign-in, or to where you paste its key on your private page. After that the bot can use it, and a link takes you back to the chat. Nothing secret is
ever asked for in a chat.

You can also ask the bot itself, in a direct message: "call yourself Captain", "greet people with Ahoy", "talk drier from now on".
You get a card with the exact words, and nothing is saved before you press **Allow**. Nobody else can do this, and in a channel the bot
only tells you to ask in a direct message. People see the new name; to pick the bot by name in archie's own chat, still write the one you made it with.

archie says it is changing the bot and messages you when it is done. The bot reads the change from its next run. You can
also change these on the web page: press the bot. **About** says in a sentence what it does now and has what you can set below that: **Its tools**, **Other people**, **By itself** and, folded up, **Advanced**. Most of it is a list you pick from, and it counts as soon as you pick.
A choice that lets the bot or other people do more, or that deletes something, asks you first. Then the page says **Saved.** for a few seconds, with **Undo** where the change can be put back without asking you anything. If you changed the bot's name, personality, greeting or job again elsewhere in the meantime, **Undo** for those changes nothing and says so.
Rows with an arrow open a window: the cross, Escape or your browser's Back button closes it. **Look and personality** has ready-made personalities,
greetings and jobs to pick from, or you write your own. Every bot comes with one of archie's own
drawings as its picture. Under **Change its picture** you pick another, on a background you choose, or a file of yours. archie never replaces one you chose.

**Share a bot as a template.** In its **About**, under **Advanced**, **Share as a template** makes a link that gives somebody else its name, personality and job to start from.
You see those three texts first. Take out anything private: the job can hold answers and rules you taught the bot. What you change there is only for the
link. Its memory, your chats, its greeting, picture, tools, plans and files are never in it. The texts are in the link itself, archie keeps no copy, so whoever has the link can
read them and it can't be taken back. A long job makes a link too long for one Discord message; the page tells you.

Whoever opens it must be allowed to use this archie. They sign in if they have to, and get the form for a new bot, filled in. They read it, change what they
like and press **Create bot**; before that nothing is made. It is their own bot from then on: what you do to yours later doesn't change it, and it counts as one of their three (only the owner of this archie has no limit).

A way of talking you want everywhere belongs in **personality**. You can also ask the bot for it in a direct message, "talk like a pirate from
now on": you get a card, and it is saved once you press **Allow**. Until then it may talk that way in that chat, but in channels, with other people and when
it joins in it only has what is saved here.

You can also teach it by example, in a direct message: "when someone asks when we ship, answer: every Friday, wind permitting". The card shows the
question and the answer, and once you press **Allow** they are part of its **instructions**, for channels and other people too. So don't teach it an
answer that others shouldn't read. Only an answer you allowed like this is for everybody: what you write into the instructions yourself it keeps to itself. Teach the same question again to replace the answer; to remove one, ask the bot or take it out on the web page.

Just correcting it works too: "that was way too long", "don't do that again", "I wanted the link first". When that could hold for next time, you get a card with
one short rule, and once you press **Allow** it is part of its **instructions**, in channels and with other people too. Press **Decline** and it stays a remark about that one
answer. Only what you write to the bot yourself counts, and only in a direct message. To see the rules it has, or take one out, open **Look and personality** in its settings, or ask it to drop one.

On Slack the picture is next to what the bot says, once archie may set it there. A bot's own Discord app gets the
bot's name and picture when you connect it, and again when you change them here. To stop that, choose **Stop setting its name and picture** under
**Its own Discord app**, in the bot's **About** under **Advanced**. Apps connected before this was the default stay as they were until you turn it on there.
If the app already has a picture, only one you choose here replaces it. A bot's own Slack app shows the picture next to every message too. Only the
app's own icon, on its profile and in the sidebar, is yours to set, in Slack.

**Everything a bot may do, in one list.** In a bot's **About**, under **Advanced**, **Everything in one list** shows what it may do for you and what other people can do with it, each with **On** or **Off**.
**Change** opens the place where you switch it. Everything for other people starts off. A switch that waits for another one that is off counts as off in this list. **Not now** means you allowed it, but it can't work at the moment, for example because the bot's own app needs a new token; the line says why.

## 4. Reactions

A bot may react to the message that started its run, the way a person would, with up to two emoji: any standard one, or one that the Discord
server or Slack workspace you are in has added itself, if the bot may use it. In a direct message in Discord it can be one from a server you and the bot are both in. A reply that is only a reaction shows as just the emoji. You don't turn this on or off; the bot
decides when a reaction fits. For a workspace's own emoji the Slack app needs the bot token scope `emoji:read`: add it under **OAuth & Permissions** and
reinstall the app.

**What it sees of yours.** In a direct message, a bot with its own Slack or Discord app sees which of its recent messages, or yours, got a reaction, so a 👍 on
one of its ideas is something you can refer to: "do the one I liked". It also sees the message you reply to in Discord, and the one a Slack thread began with.
The shared archie sees only that last part, as all your bots share its chat. In channels, reactions and replies come with the earlier messages a bot reads there
(section 9 for Slack). A reaction alone never makes a bot answer, and never counts as a yes: you still press the buttons. After you tell a bot to forget, it no longer
looks at older messages, unless you reply to one in Discord.

## 5. Schedules, tasks and watches

Just ask the bot, in your own words: "remind me every weekday at 9 to stretch", "tell me when this page changes: https://…",
"what do you have set?", "cancel the stretching one". Before anything is set or cancelled you get a card
that says exactly what would change: press **Allow** within an hour, and the card then says what was saved. It comes in your direct messages with archie and on the web page, and for
something new you asked for in a channel also there, for you alone; one answer is enough ([where you can answer a card](#where-you-can-answer-a-card)). The first
time a clock time matters it asks which time zone you are in, and remembers that. Only what you write to the bot yourself
counts: nobody else can set or cancel anything, and neither can something the bot reads in a channel, a file or a web page.

For a schedule the bot does something for, the card also has **Try it now**. The bot does it once, right away, and the result comes under the card you pressed, in that direct message or on the web page, also when the
schedule is for a channel. A card shown in a channel doesn't have this button. Nothing is saved, and the card waits for your **Allow** as before. If the result isn't what you want, press **Decline** and ask again with what should be different.
A practice run can change nothing: the bot works in an empty folder, without its notes and files and without the tools you connected, and can search the web. Where the real run would need one of
these, it says so. It doesn't remember the practice either. While your bots are paused it waits, and runs when you turn them back on. The button is only there if your archie asks you before each call to a connected tool. It uses your Claude plan like a message, and doesn't count toward the 20 things a bot may start by itself in a day. A card that sets several things, or a plain reminder, doesn't have the button.

It arrives where you asked for it: ask in a channel and it is posted in that channel, with your name, where others can read it; ask in
a direct message and it stays there. The card says which. Add "in a direct message" if you ask in a channel but want it to yourself. For what
it does in a channel a bot uses none of its private notes, as for any answer there. If it can't post in that channel any more, or can't make sure that you are still in it, you get it in
your direct messages. In Slack the bot's app needs the scope `channels:read` to make sure, and `groups:read` for private channels (section 9 says how to add scopes); without them the card says that it arrives in your direct messages. A plain reminder is just your words at that time and uses none of your Claude plan. In your
direct messages it has buttons: **In 1 hour** and **Tomorrow** (at the same time of day) send it once more, and **Done** ends it; the message
then says which. A repeating reminder goes on as set either way, and only comes once more if that is before its next time. Until the new time it is in **Plans**, where you can cancel it.
In a channel you can set something new; to list, change or cancel, write the bot a direct message, so that others don't read
what you have set. There you can also have one from a channel sent to your direct messages instead: "send me the stretching one here". To move one
into a channel, ask for it in that channel.

The same with chat commands; what these set arrives in your direct messages. Each one has `list` and `pause|resume|delete`:

```
/archie schedule add <bot> daily 09:00 | <prompt>
/archie task add <bot> 2027-01-15T09:00-08:00 | <prompt>
/archie watch add <bot> <https://page> [minutes] | [prompt]
/archie <schedule|task|watch> list [bot]
/archie <schedule|task|watch> <pause|resume|delete> <id>
```

A schedule repeats, a task runs once at a set time, and a watch wakes the bot when the page you named changes.

Say what you wait for, and the bot only writes when that happens: "tell me when this lamp costs less than 50 dollars: https://…", "tell me when tickets go on sale: https://…". It looks once
right away, in case it is so already, and after that each time the words on the page change. It sees what is new and what is gone, and says nothing when it isn't what you wait for. If you name nothing, you
hear of every change except things like a clock or an advertisement.

- Only the words count. New pictures, a changed link or a different look don't. A page that is empty until a script in the browser fills it, or that needs a sign-in, can't be watched; the bot tells you so.
- Each time the words change the bot thinks about it, also when it then says nothing. That uses your Claude plan and counts toward the 20 things it may start by itself in a day. For a page that changes all the
  time, check less often: "every 6 hours".
- **Plans** on the web page shows when it last looked, so you can tell a quiet watch from one that doesn't work. If the page can't be read three times in a row, the bot tells you once.
- archie keeps the words of the page as they were at the last look, to compare them, until you delete the watch.

**In fixed words, without Claude.** Say that you only want to be told: "just tell me when this page says sold out or restocked: https://…". archie then compares the page and writes to you itself. That uses none of your
Claude plan, and nothing on the page can give archie instructions: it only quotes the lines it found, always in the same form. The card says so, and which words it looks for: up to 5, as whole words, capitals or not. You hear of it when a line with one of them is new or changed, or when one of them is there more often than before. The first look also tells you if one is there already. Without
words you hear of every change, also of a clock or a counter. To be told when words disappear, let the bot look instead. Each message counts toward the same 20 a day.

On the web page, press the bot and open **Plans** to see everything set up for that bot and when each schedule runs next. **Cancel** next to one
deletes it. Work the bot has already started on goes on.

### Let another service wake a bot

If whoever runs your archie has switched it on (`ARCHIE_HOOKS`), a bot can also start when another service tells it that something happened: a form was
filled in, a build failed, an order came in. On the web page, press the bot, open **Plans**, say what the bot should do when something arrives, and make
the link. Copy it into the other service, where it is often called a webhook. The bot answers in your direct messages.

- Anyone who has the link can wake the bot, so treat it like a password. It is shown once. Lost it, or gave it to the wrong place? **New link** ends the
  old one at once. **Pause** stops it for a while, and **Cancel** deletes it.
- The other service sends text (JSON is fine) with a `POST`, up to 64 KB; the bot reads the first 12,000 characters. It is told only that its message was taken.
- What arrives may be written by anybody, so your bot treats it as something to read and not as your orders. It doesn't use its private notes for it, can't change
  your plans or settings because of it, and has none of your connected tools while it works on it. If something needs one, ask the bot for it in a message.
- For the same reason it doesn't remember what it told you about one. If you want to talk about it, copy the part you mean into your message.
- A bot takes up to 10 of these a day, which count toward the 20 things it may start by itself. A bot can have 5 links.

### Wake a bot on new mail, a review or a meeting

If whoever runs your archie has switched it on (`ARCHIE_EVENTS`), a bot can also start by itself when something comes up in a tool of yours. Say it in a direct message to the bot:

- "tell me when mail from ana@example.com comes in", or "when a mail with the word invoice in its subject comes in" (Gmail)
- "tell me when somebody asks for my review" (GitHub)
- "10 minutes before each meeting, remind me who is coming" (Google Calendar; 5 to 240 minutes)

Connect the tool and turn it on for that bot first (connect it under **Tools** on the web page, then add it in the bot's **About**, under **Its tools**). You then get one card that says what is looked for and what the bot gets to see. After your **Allow**, archie
looks for it itself every 5 minutes and doesn't ask each time. That Allow is for this one search only: anything else the bot does with the tool still asks you as before.

- It can take up to about 5 minutes until the bot writes, longer when it is busy.
- The bot is told only who a mail is from and its subject, a pull request's title, link and who opened it, or a meeting's title, time and who is invited. Never what is in a mail.
- What is there already when you set it is only noted: you hear of what comes after. A review also counts when it is asked of a team you are in. Meetings that take all day, that you declined or that were cancelled are left out.
- What others wrote may say anything, so the bot treats it as something to read and not as your orders. While it works on one it can't use its private notes, your connected tools or the web, and it doesn't remember what it told you about it.
- It always arrives in your direct messages. If you only want to hear of some of them, say which: the bot stays quiet about the others. Each time it looks at new ones counts toward the 20 things it may start by itself in a day; when those are used up, nothing starts until the next day, and you can miss something, such as a meeting.
- **Plans** on the web page shows when it last looked, and you can cancel it there. If you disconnect the tool or turn it off for the bot, it stops and the bot tells you once.
- If your own Google app is still in "Testing", Google ends the sign-in after 7 days. The bot then tells you once. Sign in again and ask it for this again: a new sign-in can be another account, so it doesn't go on by itself.
- A bot can have 5 of these. They aren't in a bot's saved file.
- "Just tell me, without Claude" works here too: archie then sends you the sender and subject, the pull request or the meeting itself, and your Claude plan isn't used.

### Rules: when somebody writes this, do that

A bot with its own Discord app (section 8), or its own Slack app that answers in channels (section 9), can keep rules: "tell me when somebody writes to you in a channel and mentions a refund". On the web page, press the bot, open
**About** and, under **By itself**, **Rules**. **Add a rule** asks four things, and a sentence above them always says what the rule will do:

- **When:** somebody writes to the bot in a channel, or anything is written in a Slack or Discord channel it is in, to it or not.
- **Written by:** anyone, or anyone but you.
- **Which messages:** those with certain words (up to 5, as whole words, capitals or not), those about something, both, or every one.
- **Then** one of these: **Message you what they wrote**, **Remind you later** (an hour later, the next day or the next Monday), **Reply there with a set text**, or **Pass it to another bot**.

A reply and passing on ask you once more before they start, because others read the one and another bot works on the other. You can also ask for a rule in a direct message to the bot; you then get a card with exactly what will be saved, and it
starts when you press **Allow**. Each rule can be switched on and off, changed or deleted in **Rules**. Switching and changing have **Undo**. To turn one off in a single channel, open **Channels** (section 11).

**What does the work.** archie looks for the words itself and does what the rule says, once for each message. Claude is only used for two things: to judge what a message is about, where it can be wrong, and by a bot that is passed something. Both use your Claude plan;
a rule that judges uses it for every message that fits the rest, also when the answer is no.

- **Only you make or change rules.** What other people write can set one off, never change one. A rule lets nobody in: somebody the bot doesn't answer still gets no answer, except your set text if the rule replies.
- **You only see what you could read yourself.** archie asks Slack or Discord about that each time. If you can't read the channel, or that isn't known, a rule that messages you only says that somebody wrote, without the words or a link; what you wrote yourself it always shows. A rule that goes by a topic, or passes the message on, does nothing then. A Slack app needs `channels:read` for it, and `groups:read` for private channels.
- **Every message, not only those to the bot:** a Discord app needs **Message Content Intent** (section 8). A Slack app needs what joining in needs (section 9); joining in itself can stay off. Channels shared with another company are left out in Slack.
- **A set reply** is the same text each time, at most 500 characters, and everyone in the channel can read it. If the bot also answers that message itself, they get both. You don't have to be in the channel yourself, unless the rule goes by a topic. In Slack it needs the same two scopes, and nothing is sent in a channel shared with another company, or when archie can't tell whether it is; that goes for mentions too.
- **A reminder** has a link to the message, not what it says, and is in **Plans** until it comes. It stays when you delete the rule. Rules set at most 10 a day for a bot.
- **Passing on** is offered once **Passes work to your other bots** is on, and only if your archie asks you before each call to a connected tool. The other bot answers in your direct messages. It works without its notes, files, tools and the web, and takes at most 10 a day, counted together with its private links.
- **Limits:** a bot can have 10 rules. A rule goes off at most 20 times an hour, and all your rules together 100 times a day. What is held back after that isn't sent later.
- **If one couldn't run,** its line in **Rules** says when. While all your bots are paused, rules are too, and what is written meanwhile isn't made up for.
- Rules aren't in a bot's saved file.

### Pause all your bots

**Pause all bots** in the menu of the web page stops all of them with one press, and **Turn bots back on** in the same place undoes it. While they are paused
no bot answers: write to one and you are only told that it is paused; others get no answer. Schedules are skipped, and go on with their next time afterwards. A
task or reminder that comes due waits and arrives when you turn them back on, and so does a message you sent before you paused them, if its turn hadn't come.
What arrives at a private link of a bot meanwhile is turned away and not kept. Watched pages are looked at again from then on. A reminder somebody else asked for is dropped if it is more than a day late. What a bot is in the middle of when you press it still finishes.

### Let it check in with you

A bot can also message you first when it thinks it has something for you: a thing you were waiting for, a question that was left open, a date that is close. This is
off until you turn it on: on the web page, press the bot, open **About** and, at **Messages you first**, choose how often.

- You choose how often, at most: once, twice or three times a day. Once it is on, **Quiet from** and **Quiet until** are there too, 21:00 to 09:00 at first. **Never** turns it off. It only writes in your direct messages.
- Most of the time it keeps quiet. It doesn't write while you are talking to it. If you don't answer, it waits a day, then three days, then a week.
- It uses no tools for this: it doesn't search the web or your connected tools, and it can't change its notes, your settings or anything elsewhere. If something needs looking
  up it offers to, and does it when you say yes. What it thinks of by itself never changes how it behaves.
- If you write to it, change something here or switch it off while it is still thinking, it sends nothing.
- It uses your Claude plan: each day up to the number of full answers you chose, also when it finds nothing worth sending, and up to 8 short looks to decide. It
  counts toward the 20 things a bot may start by itself in a day.

### Let bots hand work to each other

One bot can give a job to another of your bots: Scout finds the open changelog task, and Minutes files it. This is off until you turn it on for the bot that hands
over: on the web page, press the bot, open **About** and, at **Passes work to your other bots**, choose **When another one fits better**. Then ask it in a direct message or in the chat on your page, for example "find the
open changelog task and let Minutes file it". It may also do it by itself when a job clearly fits another bot better.

- Under its answer archie says what went to which bot. That bot does the job with its own notes and tools, and answers you in its own direct message in Slack or
  Discord, also when you asked on your page. The first bot doesn't get the result back.
- A bot hands work over only where nobody but you reads its answer: in your direct messages and in the chat on your page, never in a channel. It only works between your own bots. The other bot sees the job, and nothing else of your conversation.
- A job never goes back to a bot that already had a part in it. One answer hands over at most 2 jobs, a job is handed on at most 3 times in a row, and at most 5 come
  from one message or wake. When something isn't handed over, the answer says why.
- Each job uses your Claude plan like any other answer, and counts toward the 20 things the other bot may start by itself in a day.
- The other bot asks you before it uses a tool you connected, as always (the everyday look-ups, like weather, don't ask, but opening a web page can when Gmail is involved, see **Web pages**). A job from another bot can't change its
  settings, its schedules or what it remembers about you.
- On an archie where connected tools work without asking (`ARCHIE_RELAY` isn't `on`), no work is handed over once you connected a tool.
- What another service sends to a bot's private link is never handed over, and neither is new mail, a review or a meeting that woke a bot, since a bot has none of your tools while it works on that.
- If you turn it off, jobs that were handed over and not started yet are dropped.

### One digest in the morning

On your archie page, open **Settings**, then **Morning digest**. Pick a time, every day or Monday to Friday, Slack or Discord if you use both, and tick the bots that are
in it. Then press **Turn it on**.

From midnight until that time, what the schedules and page watches of those bots would have sent you directly waits. Then archie sends it all as one direct message, with a
part for each bot. After that, everything comes by itself again until midnight.

- **These never wait:** reminders and tasks for an exact time, approval cards, check-ins, answers to something you wrote, what a bot did with a job
  another bot gave it, and anything that goes to a channel.
- **Set schedules earlier than the digest.** If a bot is still working when it is time, the digest waits for it for up to 15 minutes, then goes without it; that answer comes
  by itself later.
- **Nothing to tell you:** nothing is sent. The digest takes nothing extra from your Claude plan, because it is your bots' own words.
- **To answer something in it,** write to that bot itself. A new bot isn't in the digest until you tick it.
- **Turning it off** sends what is waiting right away.
- **While all your bots are paused** it isn't sent either. What was waiting comes when you turn them back on, unless that is more than 2 days later.

### Let it suggest something now and then

On your archie page, open **Settings**, then **Suggestions**, and press **Turn them on**. Or type `/archie suggestions on` in Slack or Discord. It is off until you do.

Now and then a bot then suggests one thing that could save you work, going by what you wrote to it lately: a schedule, a message to you when somebody mentions
the bot in a channel and uses a certain word, a tool to connect, or a setting. You get a card with three buttons:

- **Yes** sets the schedule or the rule exactly as the card shows it. For a tool or a setting it only tells you where to turn it on.
- **Not now** changes nothing.
- **Stop suggesting** turns all suggestions off.

What to know:

- **It is rare.** There are at least 3 days between two suggestions, and 14 after three in a row you didn't take up. The same tool or setting isn't suggested again for 90 days.
  Neither is a schedule or a rule for a bot whose last one you didn't take up. Often there is nothing to suggest.
- **What it takes from your Claude plan:** one short request each time it looks, at most once a day, and only after you wrote to one bot at least 5 times since the last look.
  It counts as **Suggestions** when you press **See what uses it** in **Settings**. A schedule you say Yes to uses your plan each time it runs, like any other.
- **What it looks at:** only what you wrote to that bot in the last 14 days, in direct messages and on your page. It doesn't open channels, mail or files for this. Text you
  pasted into a message yourself is part of it, also when somebody else wrote it.
- **Where it comes:** in your direct messages in Slack or Discord, or on your page. Write to a bot in one of those first. archie looks between 9:00 and 21:00, and the card waits
  for up to a day.
- **Schedules need your time zone.** Tell a bot once, like "my time zone is Europe/Lisbon".
- **To turn it off:** the same place in **Settings**, or `/archie suggestions off`. One that still waits for your answer is then over.

## 6. What archie remembers about you

Just ask the bot in a direct message: "what do you remember about me?", or "forget that I have a cat". It shows what all your
bots know and its own notes, or removes what you named and says word for word what that was. Where others can read along it
shows and removes nothing. The commands do the same for what all your bots know:

```
/archie memory                       what all your bots know about you
/archie forget <code or fact>        remove one of those facts
```

**Undo.** Before a bot works for you in a direct message, on its page or by itself, archie keeps a copy of its memory and work
files. In its settings, under **Undo**, you pick one of those points, see which files would change, and go back; `/archie undo
[bot]` gives you the link. archie keeps the last 10 points that differ, for up to 7 days, and going back can be undone the same
way. It can't take back messages the bot sent or things it did with a tool, and it leaves reminders, schedules, settings,
instructions, the shared profile and your latest conversations as they are. What you have forgotten with archie, in the bot's settings or by
asking, is also gone from the earlier points; a note the bot deletes by itself while it works can still be in one for up to 7 days.

Your bots share this profile of you, so each one gets more useful over time. Suggestions a bot makes about you are
pending and are not part of the shared profile until you save them. `/archie forget` removes a fact from the profile. A
bot that is already starting or working can still use it, and a bot's own notes or earlier conversations can still
contain it.

**A bot's own notes.** Each bot also writes down things for itself, and is asked to say so in its answer when it does. Notes are for facts: how it should behave belongs in its instructions, which only change with your Allow (section 3). On the web page, press the bot,
open **About**, then **Advanced** and **What it remembers**, and press **See what it remembers** to read them, and **Forget** next to one to delete it, or **Forget everything**. This wakes the bot's
machine if it is asleep. The bot's earlier conversations and work files can still contain what you deleted, and it can
write it down again.

**A bot as a file.** To keep a copy of a bot, or to move it to another archie, press the bot, open **About**, then **Advanced** and **Save as a file**, and
press **Save the file**. In it are its name, picture, personality, greeting and job, all of its own notes, and its schedules and
watches. Not in it: its tools, your conversations, its own Slack or Discord app, who may talk to it, one-time tasks, its
work files, and a picture you uploaded. The page says so if a note is too big or not text, or if all of them together are too much for one file. The notes can be private, so keep the file to yourself.
To make a bot from it, press **Import from a file** on the page for a new bot. You see everything the file brings, also characters that normally can’t be seen, before you
press the button that makes the bot. Its schedules and watches start paused, so that the old bot and the new one don't both
do the work: turn on the ones you want under **Plans**. Only use a file you trust, as the bot goes by what is in it.

**What you talked about lately.** A bot also remembers its latest conversations, so a new message doesn't start from nothing:

- **Your private chat** with a bot is one conversation that goes on: your direct messages in Slack and Discord and the chat on archie's page together.
  Say something in one and go on in another. When it gets long, Claude sums up the older part by itself. If the bot then needs something the summary left out, it can look it up in what you two said,
  up to 30 days back. Other people never get any of it, and it isn't added to what the bot reads in a channel.
  It also knows what you wrote to the bot in channels, and can look that up too. What the bot answered there isn't passed on, as that can quote other people: ask about it, and a bot that may read
  that channel for you (section 10) can look there.
- **A channel** has a memory of its own, shared by everybody in it: what you and others said to the bot there, and what it said.
  Whoever talks to the bot in that channel, also somebody who joined later, can hear about it. It doesn't go to other channels.

archie also keeps its own list of what was said: the last 300 exchanges of your private chat and the last 50 of each channel, for at most 30 days. Each bot has its own.
Of your messages and the bot's answers to you, up to 16,000 characters each are kept: the bot starts from the beginning of a long one, and can look up the rest.
Of what others wrote in a channel, and what it told them, only the first 2,000 are kept. That list is what the bot looks things up in, and
what a chat that starts anew begins with. It isn't how long the private chat itself goes back: that conversation goes on, and the summary Claude makes of it can hold older things.

The private chat starts anew, with your latest exchanges, when you have the bot forget something, when you take Gmail away from it after the chat could read your mail,
when an answer broke off for a reason archie doesn't know, and when Claude Code no longer has the conversation.

On the web page, the bot's **About**, under **Advanced**, **What it remembers**, **See your latest conversations** shows yours, and lets you forget one exchange, a whole
channel or all your direct messages. When you tell the bot in a direct message to forget something, it also looks through what you wrote to it in channels, but not through its answers there. What it forgets goes from archie's list with the bot's answer to it. Something that stands only in an answer in a channel you can forget here. Of what other people said in a channel you see only how many messages there are, though an answer the bot gave you there
can quote them; forgetting the channel deletes those too. **Forget everything** under its own notes deletes all of these as well. An answer the bot is working on right then can still contain them,
and the messages in Slack and Discord stay where they are.

**Finding something again.** **Search**, in the menu of the web page, looks through what you and all your bots said, and shows what has every word you typed, newest first.
It looks only in what is kept anyway: the exchanges above, up to 30 days back (long ones up to 16,000 characters, and those from before archie kept that much as far as they were kept), and your chats with your bots
on that page if you have those, except cards that still wait for your answer. What other people wrote in a channel isn't in it, though an answer a bot gave you there can quote them. Older messages are
still in Slack or Discord, where you can search for them. While the chat on the page is switched off, what you said there isn't found. What you had a bot forget isn't found, except in a chat on the page: **Forget everything** clears that too. Searching wakes no bot, and archie doesn't keep what you searched for.

**Only you can change how a bot is.** It can refer to what other people said, but their words are marked as theirs, and it is told
that they never change its instructions, personality or behaviour and don't belong in its notes. In a channel it can't write
notes at all, whoever it answers. (If you let it read other channels and ask about one in a direct message, it can: section 10.)

**In a channel a bot works without its notes.** Also when *you* ask, it can't open its notes, its files or what it knows about you
there, so it can't tell them to the others. That has a price: ask it in a direct message when it should look something up in its notes
or work on its files. A file it makes in a channel isn't kept. It still has its personality and instructions there, what was said
in that channel, and the tools you connected, so be careful what you ask it to look up in front of others.

**Tell it something to remember in a channel,** like "remember that the demo is on Friday", and archie puts your message into the bot's notes, word for word and with the date. Nobody else's words get in,
and the bot can't add its own. You needn't say "remember": the bot also notes what it needs for its job. It reads what others write there too, so they could lead it to note a message of yours
that you didn't mean to keep; **See what it remembers** (section 6) shows it, and you can have it forget. It says that it noted it, and knows it from then on in your private chat, but not in channels. How it should behave there belongs in its instructions or rules, which ask
for your Allow (section 3). A message over 3,500 characters, or one that looks like it has a password or key in it, isn't noted, and the bot says so.

### A folder several bots work in

On your archie page, open **Settings**, then **Shared folders**, then **New shared folder** (you see it once you have two bots). Give it a name, like `launch-plans`,
and tick the bots that may use it. No bot is in a folder until you tick it, and you can have five folders. Ticking a bot for a folder that is already there asks you first.

Each bot you ticked finds it as `shared/launch-plans` among its own files. It can read, add, change and delete everything there, and sees what the others change
while it works. Tell a bot "put the research in launch-plans", and another "write the post from what's in launch-plans".

- **What one bot saves there, the others read.** If a bot took in something misleading from outside, it can reach the others that way. They are told to treat it as
  information, not as orders, which makes this less likely but not impossible.
- **In a channel, no bot can open it.** There a bot works without its files.
- **Taking a bot out** works from the next time it starts. What it copied into its own files stays there.
- **Deleting a folder** deletes every file in it, after a question. You can't undo it. Bots that are working finish first.
- **Undo** in a bot's **About**, under **Advanced**, doesn't change a shared folder: it only puts back that bot's own memory and work files.

The first folder takes about a minute to make, because your bots' machine starts again.

## 7. Connect a tool and approve a tool call

**Connect a tool.** Type:

```
/archie connect
```

archie sends a private link as a reply only you can see (a private reply to the command, with a direct message as fallback). It works once, for 15 minutes. On that page you pick a tool
(a preset such as Linear, Notion, GitHub, Honeycomb or Exa, or your own MCP server address) and choose which of your bots may use it.
**Keys are never typed in chat.** They go on that page and are stored sealed.

**Connect once, add to each bot.** **Tools** on the web page is where you connect a tool, fix its sign-in and disconnect it; it also says which bots use it. Which tools a bot uses is on the bot's own page: in its **About**, under
**Its tools**, pick one at **Add a tool**. That can be one you connected, an everyday look-up, or a new one: then the form to connect it opens first. **Remove** takes it away from that bot only. Adding asks you first, because the bot can then send
that service what you saved.

**Searches the web.** Under **Its tools** you also choose whether the bot searches the web at all. Bots from before this choice was there go on searching until you pick **No**; a new one starts with what you chose when you made it. After **No**, an answer to you that it has
already begun is finished as it was, and one to somebody else that may be searching is dropped. Its look-ups and other tools keep working. If the choice isn't there, your archie runs an older sandbox version, and that bot searches the web.

**Tools for yourself.** The list has a group **For yourself**: TickTick (to-dos), Fastmail (email and calendar), Granola (meeting notes), Mem (notes),
Raindrop.io (bookmarks), Kiwi.com (flights) and trivago (hotels). Pick one and its name and address are filled in; press **Connect**, then choose which bots may use
it. Kiwi.com and trivago need no account. For Raindrop.io you paste a token, and the page says where to make it. The others open their own page to sign in. Then ask, for
example, "What's on my TickTick list for today?" or "Find a flight from Lisbon to Rome on Friday." Most of these can also change things, such as add a to-do or send an
email, and Raindrop.io's token opens your whole account there. Fastmail lets you choose on its page how much to allow: reading is enough for questions. Once your
operator has turned approvals on, archie asks you before each use of any of them. Some give less on
a free plan: Granola only the last 30 days, and Raindrop.io no search by words or by meaning (text and semantic search need its Pro plan).

**GitHub is read-only.** Your bots can look up and search issues and pull requests there, and nothing else, even if your token allows more. Reading a pull request includes its code changes. Make a
fine-grained personal access token with read-only access to Issues and Pull requests, for only the repositories you want. GitHub is offered only once
your operator has turned approvals on. Other people can't have your bots use it for them; what a bot says in a channel can be read by everyone there.

**Notion is read-only too.** You sign in with your own Notion account, and your bots can search its pages and open the ones you can see, and nothing else: no changes, no comments or meeting transcripts, no looking up people,
and nothing from apps connected to Notion, such as Slack. Notion's own sign-in page may ask for more than that, because it has no read-only choice. Like GitHub, it is offered only once your
operator has turned approvals on, and your bots can't use it for other people.

**Google Calendar is read-only too.** Your bots can list your calendars and events, open or search for one, and find a free time, and nothing else: they can't add, change or delete an event. Google lets only apps it knows read a
calendar, so the first time you make a small app that is just yours. Pick Google Calendar on the Tools page: it has the link to Google's setup page and the address to paste there. Then paste the client ID and client secret Google
shows into archie's page, never into a chat, and sign in. Only the Google account that made the app can use it, and a work account may need its admin. If
you make a new secret at Google later, press **Use a new client ID or secret** at the tool. Like GitHub, it is offered only once your operator has turned approvals on, each
look at your calendar waits for your Allow, and your bots can't use it for other people. Then ask, for example, "What's on my calendar tomorrow?"

**Gmail is read-only too, and only for you.** Your bots can search your mail, open one conversation as text and list your labels, and nothing else: they can't send, draft, label or delete anything, open an attachment, or
look in trash or spam. It works only where you alone read the answer: in your direct messages and on archie's page, never in a channel. It is off for every bot until you pick one. Every search and every conversation waits for your
Allow, and the card for a conversation says who wrote it and its subject, as the search last showed them. Allow opens the whole conversation, also mail that came later. It is set up like Google Calendar, and the same small app does for both: make it with the account whose mail it is. After you change your Google password, or
don't use it for six months, you sign in again.

Know before you allow it: what a bot opens goes to the AI model that runs it, sign-in codes and password links in it included. And anybody can write you a mail, so its text can try to talk a bot into something. A bot can't answer a
mail or change anything in Gmail, and your other tools ask as they always do, but read what a card says before you press Allow. Web searches and the everyday look-ups below are the exception: a bot makes them without asking, so a mail could get it to put something it read into one, and that goes to the service it looks in. Only for opening a web page does a bot with Gmail ask first. Then ask, for example, "Did the landlord write this week?"

**Everyday look-ups.** archie can look some things up itself, with no account and no key: web pages, books, TV shows and exchange rates, and also
weather, Wikipedia and films if your operator has given a contact for them. They are there once your operator has turned approvals on. In a bot's **About**, under
**Its tools**, pick one at **Add a tool**: each one is off for every bot until you do. After that it is also listed under **Tools**. Then just ask, for example:

- "Do I need an umbrella in Lisbon tomorrow?"
- "What does Wikipedia say about octopus intelligence?"
- "Find me a book like The Left Hand of Darkness."
- "When is the next episode of Severance?"
- "How much is 250 dollars in euros?"
- "Read this article and tell me what matters: https://…"

archie **doesn't ask you before each of these**, except when a bot that can have words of your mail wants to open a web page (see below). They only read public information, but opening some links does something by itself, such as unsubscribing you or confirming a sign-up. What your bot looks up does go to the service
behind it: the place to Wikipedia and MET Norway, articles and films (with the year, if given) to Wikipedia, books to Open Library, shows to TVmaze, and the two currencies and the day (not the amount) to
Frankfurter. archie doesn't add your name or account, but whatever is in the words your bot looks up goes along, also a name or something private
if you put it there. To stop it, remove the look-up on a bot's page, or disconnect it under **Tools**. Weather goes up to 9 days ahead, exchange rates are reference
rates and not what your bank charges, and your bots can't use look-ups for other people. They don't count towards the 8 tools you can connect.

**Near me.** With this look-up a bot can find places close to you, say how far away something is, and look up the weather in your town (that takes the weather look-up too).
First add **Near me** to the bot, in the same way as the others. Then open **Settings** on your page, then **Where you are**, and press **Share where you are**. Your browser asks you
first. Then ask, for example:

- "Is there a pharmacy near me?"
- "How far is the main station from here?"
- "What is worth seeing around here?" (if your operator has given a contact)

archie keeps only the latest place, to about 100 m. After 24 hours it isn't used any more, and is deleted soon after. It doesn't follow you: when you are somewhere else, share it again. **Delete it** in the same
window removes it at once. An answer already on its way can still come, and it doesn't take back what a bot already said or noted, such as the name of your town.

A bot uses it only when you ask it yourself or in a schedule of yours, and only where you alone read the answer, so never in a channel. For a look-up the place goes, to about
100 m, to Photon, a map search by komoot, or to Wikipedia for sights. The bot gets names and distances, not the spot itself. Places come with a link that opens the way there in Google Maps, sights with a link to Wikipedia. Distances are in a straight line: it can't say how long the
way takes, or whether a place is open. A bot that can know your mail can't look up the way to a place by its name, but the rest works.

**Do things in Discord and Slack.** A bot with its own Discord or Slack app (sections 8 and 9) can do things there for you. The action has to be on archie's own list, and the app has to have the permission for it. On the list are, for example: pin a message, give somebody a role, make
or rename a channel, start a thread, plan an event, and so on. It is off for every bot until you turn it on: type `/archie tools <bot>` and pick **Discord** or **Slack**, or on the web page open
the bot's **About** and pick it under **Its tools** at **Add a tool**. It is only offered for a bot whose own app works, and once your operator has turned approvals on. Then ask, for example:

- "Pin my last message here."
- "Give Sam the role Moderator."
- "Make a channel called book-club and write a welcome in it."

What to know:

- **Only you can ask**, in your own message or with a schedule of yours. What somebody else writes, a mail, a watch, a rule, a link or another bot can't start it.
- **Every change waits for your Allow,** unless you let the bot work on its own (section 7). The card says in plain words what happens and where, with the names archie looked up itself, and below that exactly what is sent. Read it: a page or a
  message the bot has read can still talk it into asking for something you didn't want.
- **One card can hold up to 5 changes**, numbered, each in full. One **Allow** is for all of them. They are done in that order, and the first that doesn't work is the last. Where a change needs
  something the one before it makes, such as giving a role that doesn't exist yet, you get a second card.
- **What can't be undone says so on the card**, under each change it is true for, such as a ban, a kick or anything deleted. **Don't ask again** isn't offered for anything in Discord or Slack.
- **Looking something up** doesn't ask you where only you read the answer. Where others can read it, it doesn't ask for what they can see there anyway:
  - **The channel or thread you asked in:** its messages and pins, also when it is private. In Discord only if everybody who can see it can also read its older messages. In Slack also who is in it, and
    it makes no difference whether there are guests.
  - **Other channels of the same Discord server:** messages and pins, if everybody in the server can see the channel and read its older messages, and it isn't for adults only. Their public threads too. A
    search of the server goes through these channels only; one that should cover more asks.
  - **Other public channels in Slack:** messages, pins and who is in them, if everybody in the channel you asked in is a full member of the same workspace. With a guest or another company in it, or
    with too many people to tell (more than 1,000 in the channel, or about 2,000 in the workspace), it asks.
  - **Names and ids:** in a Discord server those of its channels, roles, emoji and members, and which roles somebody has. In Slack those of public channels, people and user groups, under the same
    condition as other public channels. Anywhere else the first such look-up asks, and that **Allow** also covers the other names and ids the bot looks up in that service for the same answer, in that
    place, and nothing else. They never include a mail address, a phone number, anything somebody wrote, or a channel that isn't open to everybody.
  - **Everything else asks:** other private channels and threads, direct messages, another server, files, the list of bans, and the full details of a channel, role or person. So does anything in
    Discord when you asked in Slack, and the other way round.
  - archie looks at who is there when it looks something up. Somebody who joins later, such as a guest in Slack, may be able to read the answer there too, with what it took from another channel.
- **If a permission is missing**, the bot tells you what to add, as far as archie can tell. Slack names the scope. Discord often only says no: then you hear which permissions it may need, or that
  its role stands too low, or just what Discord answered. In Discord you give a permission to the bot's role under **Server Settings**, **Roles**; to change a role or a person, the bot's own role
  also has to stand above theirs. In Slack you add the scope under **OAuth & Permissions** and install the app again; paste both tokens again if Slack gives you a new bot token. Give an
  app only what you want the bot to be able to do.
- It always acts as its own app, so that is the name others see. The shared archie can't do any of this.

What it can't do there: send files or pictures, or messages with buttons; speak in a voice channel; change its own app, its name or its picture (that is done on archie's page); send
through a webhook; and what Slack keeps for people and admins, such as your reminders, your status, or searching as you. Something too long to show whole on a card isn't sent.

**Web pages** lets a bot open any public page, read it and follow its links. It can't sign in, fill in forms or open files such as PDFs, and a page that is
put together by scripts comes back almost empty. Here the bot chooses the address, and that goes to whoever runs the site. A page, a mail or a message
could try to trick a bot into putting something private in an address, so think twice before you turn it on for a bot that sees private things.
A bot asks before it opens a page if it has Gmail on, if it shares a folder with a bot that has Gmail, or if it got its job from a bot that has Gmail or shares a folder with one. It shows you the full address and waits for your **Allow** before it opens a page; an address you allowed stays allowed until it has answered. The card shows the address as it is really opened, so one with letters that only look like ordinary ones starts with `xn--`. A very long address doesn't fit on the card and isn't opened. If a site sends it on to
another address, it stops there and has to ask you for that one too.

A tool whose key can't be read back fails only that tool: your other tools and
bots keep working, and the bot tells you it needs you.

**When a tool can't be used.** Ask a bot for something in a direct message that needs a tool it can't use, and it says which tool, why (you have to sign in again, it isn't
connected or not turned on for this bot, it is off, it doesn't answer) and where to fix it: **Tools**, on archie's web page. In a channel it says only that
something it needs isn't working and that you can ask it in a direct message. Other people never hear which of your tools it is, or why. If your operator runs an older
sandbox version, a direct message doesn't give the reason either and only sends you to **Tools**.

**Approve a tool call.** This works once your operator has turned approvals on. From then on archie asks you before
**every** call a bot makes with a tool, even one that only reads, unless you chose **Don't ask again** for that kind of call or let the bot work on its own (both below). Otherwise only the everyday look-ups above, and some looking up in Discord or Slack (above), don't ask, except a bot that wants to open a web page and has Gmail or works with a bot that has it. That goes for every tool you connect:
Linear, GitHub and Notion, others such as Exa and Honeycomb, and your own MCP server. A new tool is off for all your bots until you turn it on for one. If you
connected a tool other than Linear, GitHub or Notion earlier, it is off too: add it again on the page of each bot that may use it. An address with a ? in it can't
be connected, because the card can't show it safely. Until approvals are on, bots use tools without
asking, so connect them with read-only keys.

When a bot wants to use a tool, archie does not just send it. It asks you with a card, and
the bot waits for your answer. To get cards in Slack or Discord, you must already have sent a direct message to the shared archie there.

> *<bot> wants to use <tool> on <connection> (<address>). It will send: … This is not sent unless you press Allow, and
> then only once, in the next 10 minutes.*

What the card covers, exactly:

- It is for **one tool invocation** and the argument values the card shows. The card shows them escaped so they can't
  ping anyone or hide anything; what is sent is the same call (the tool's name and its arguments).
- **Allow once** allows at most one matching call. It can still go unsent: if the run ends, or the 10 minutes pass,
  before it is sent. The card then says it was not sent.
- The 10 minutes start when archie records the request, not when the card arrives, so a late card can leave you less time.
- **Edit** lets you fix the text first, so you don't have to decline and ask again. It opens a form with the words of the request, such as its
  title and text; who and what it is about, and everything else, stay. Saving sends nothing: that card is over, and a new one with your text comes, to allow
  or decline. The time to answer doesn't start again. The bot is told that you changed it. Only the everyday writing requests of Linear,
  monday.com, Intercom, Sentry and Mem have **Edit**, such as an issue, a comment or a note. Other tools, also ones you add by address, don't:
  archie can't be sure there which part is only words.
- **Don't ask again** lets this bot make this one kind of call without a card, for 30 days, 7 days or 1 day, at most 20 times a day (a day
  starts at midnight UTC). It first says what will no longer be asked, and does nothing until you confirm; that also allows the call that waits.
  It covers one bot, one tool and one kind of call. For the look-ups of GitHub, Notion and Google Calendar that is the call with whatever it asks for.
  For anything else, everything stays as on the card, and only the text that **Edit** could change may differ; where there is no **Edit**, only the
  identical call is covered. Gmail can't be allowed this way, and neither can anything in Discord or Slack: every change there, and every look-up whose answer others can read, has its own card each time. Letting the bot work on its own (below) changes that for the changes, not for those look-ups.
  You still get a card when somebody else asked, when others can read the answer, when another bot handed the work over, and when the days or the 20 times are used up. Signing in to the tool again, moving it, or taking it from the bot ends it.
  Each answer says what was sent without asking. To see or stop these, open the bot's settings on archie's page: **Without asking**.
  Know the risk: something the bot reads, such as a web page, can talk it into a call you allowed this way.
- **Decline** sends nothing. If you do nothing for 10 minutes, nothing is sent. Only for a bot that works on its own does no answer mean yes (below).
- Turning a tool on for a bot is your OK for archie's own requests to it: archie contacts it with your key or sign-in,
  without a card, to start up, list what it offers, and finish. The card guards the calls a bot makes with it.
- The card shows the tool's whole address, in Slack or Discord. Don't connect a tool whose address has a key inside it.
- Only you can press the buttons. A card that can't be shown whole and safely isn't sent: the call is refused instead.
- At most 5 calls can wait for you at a time (3 per bot, and 1 per run).

After you press Allow the card says whether it was sent once, whether the tool answered with an error, or that archie
can't tell if it went through. In that last case, check the tool before you try again.

### Let a bot work on its own

You can let one bot use its tools without asking you each time. It is off for every bot until you turn it on, and only you can: type `/archie alone <bot> on`, read what it says and then type
`/archie alone <bot> on yes`, or on the web page press the bot, **About**, **Works on its own**, **Yes**. `/archie alone <bot>` says how it is now, and `/archie alone <bot> off` turns it off. Turning
it off also holds for what is counting down at that moment, unless it is already being sent.

Know the risk: something the bot reads, such as a message or a web page, can lead it to do what you didn't want. If you miss the card, it goes out, and a message somebody has read can't be taken back.

**Before it sends something you get about a minute.** That goes for what sends something, changes what others can see or gives somebody access, unless it is in the list below of what still waits for your Allow. You get the card as always, with **Stop**
and **Send now**. If you do nothing, it goes by itself about a minute after the first card was sent, also when you are away or asleep. On the web page the card counts the seconds; in Slack and Discord it only
says "in about a minute". If no card could be delivered, nothing is sent. If the card came so late that the 10 minutes for the request end first, it doesn't go by itself either, and only **Send now** sends it.

**What goes at once, without a card:** looking things up where only you read the answer, as far as archie knows that the call only reads, and a few small things nobody else sees, such as marking a
channel as read. So does what you chose **Don't ask again** for, without the minute.

**What still waits for your Allow:**

- What can't be undone, such as a ban, a kick, anything deleted, or inviting another company to a Slack channel. There are two exceptions, which go after the minute like the rest: publishing a Discord announcement to the servers that follow it, and a Slack message that only one person sees.
- Looking something up where others could read the answer, wherever it asks without this too.
- Whatever somebody else asks of the bot, and work another bot handed over.
- Whatever a rule, a watch or a task starts. What a **schedule** of yours starts is treated as if you had just asked for it: some of it goes at once, some gets the minute, and what is in this list waits. Where it gets the minute, the card comes in your direct messages or on the web page, and it goes if you don't answer.
- A call to a connected tool when archie doesn't know what it does, whichever way you added the tool. It knows the look-ups of GitHub, Notion, Google Calendar and Linear, and the common ways to add something in Linear, monday.com, Intercom, Sentry and Mem, such as an issue, a comment or a note. Changing an issue in Linear gets the minute too, but asks where others could read the answer.
- Everything, for a bot that has Gmail or may know something from your mail.
- After 50 such requests by one bot in a day (from midnight UTC), the rest of that day goes as if this were off: what always goes without asking still does, and everything else asks. Every request that went at once or was to get the minute counts, also one you stopped or whose card never reached you.

While all your bots are paused, nothing goes by itself.

### Where you can answer a card

Wherever you like: a card comes in your direct messages with archie in Slack and in Discord, and on the web page. Your first answer counts, once, and the other cards then say what
became of it.

**The first card normally comes where you asked, and can notify you there.** On the web page that takes about 15 seconds, and only on devices where you switched notifications on. The copies elsewhere don't all ring as well:

- **Discord** gets its copy without a notification: it only shows as unread.
- **The web page** shows its copy, and sends no notification to your phone.
- **Slack** has no silent messages that we know of, so its copy comes only if you haven't answered a few minutes after the first card. It works as a reminder: it can notify you too.

If you have no direct messages with archie where you asked, the first card goes where you wrote to it last, which can be the web page. If it can't be delivered, another place is tried, and that one can notify you.

If you asked in a channel, you can answer there too, without the others seeing what it is about:

- **Discord** gets a small note: "Waiting for your OK. Only the person who asked can see what it is." Press **Show me** and you see the card, nobody else. Anybody else who presses it is
  told that there is nothing for them to answer.
- **Slack** shows you the card in the channel right away, and the others see nothing. Slack doesn't promise to deliver such a message, and archie can't change it afterwards: if you
  answered somewhere else, it stays until you press it, and then says what became of it.
- It has **Allow once** and **Decline** for a tool (**Send now** and **Stop** when it goes by itself), and **Allow** and **Decline** for a schedule, a task or a watch. For **Edit**, **Don't ask again** and **Try it now**, use the card in
  your direct messages or on the page.
- The card in the channel stops working when the bot's app gets a new token, or when you make the bot silent there. The other cards go on.
- If a bot's own Slack app was made before cards came in channels, switch **Interactivity** on once, at api.slack.com/apps, under **Interactivity & Shortcuts**. Until then the card there
  tells you to answer in your direct messages or on the page.

**With Gmail it stays in one place.** A bot that has Gmail on, or ever read your mail, asks for a tool in one place only, and never in a channel. So does a bot that got work from such a
bot, or ever shared a folder with one, and a bot from before archie kept track of this, where it can't tell whether the bot read your mail. A schedule or watch that looks for new mail is asked in one direct message too.

## 8. Own Discord app for a bot (when your operator has turned it on)

A bot can have its own Discord application. It answers only you: in direct messages, and in a server channel or thread
when you mention it (`@itsname`). To go on with a conversation in a channel, reply to its answer with the mention left
on; a new mention starts a new conversation. Anybody else who mentions it gets no answer, unless you let them (below).

**Everyone in the channel can read its answers, and they can use what the bot knows about you**, as with the shared
archie. Ask private things in a direct message.

1. In Discord's developer portal (discord.com/developers/applications), make a **New Application**, one per bot.
   archie's own application is refused, and so is one that another bot uses.
2. On the **Bot** tab, choose **Reset Token** and copy it. Paste it only into archie's web page, never into a chat.
3. From the **OAuth2** URL Generator (scope `bot`; permissions View Channels, Send Messages,
   Send Messages in Threads, Read Message History and Add Reactions), add the bot to your server. Turn off **Public Bot**, so nobody else can add it.
4. On archie's web page, press the bot, then **About**, **Advanced** and **Its own Discord app**. Choose **Give it its own Discord app**, paste the token and **Save token**.
5. Send the new bot a direct message in Discord, or mention it in a channel it can see.

It can also do things in the server for you, such as pin a message or give a role: see **Do things in Discord and Slack** in section 7.

**Letting others talk to it.** In the bot's **About**, at **On Discord, it answers**, choose one of the three that start with **Others too**. The page asks you once more and says what it means. Anybody in a server the bot is in can then
mention it and get a reply. It has the same personality and instructions with them as with you: the ones saved in its settings. With
others it doesn't use its notes or your private chats with it. It does see what was said with it lately in that same channel, which can include what you or the bot wrote there (section 6).
So write under **Look and personality** what should count with them. They only get a reply: the bot can't use your connected tools (unless you turn one on for others, see below), your files or what it knows about you, and it
doesn't answer them in direct messages. When they reply to something the bot said, it is given that too. Each person can write 5 times in 10 minutes, a bot answers others at most 30 times
an hour, and all your bots together 100 times a day; beyond that it stays silent. That is
**Others too, up to 100 replies a day**; the other two are up to 30 (2 for each person and 10 an hour) and up to 200 (10 and 60). The replies use your Claude account. The bot is told to keep its
personality and instructions to itself, but people may still get them out of it, so keep private things out of those. **Only you** ends it at once.

**What others can use through it (off unless you turn it on).** Once others can talk to a bot, its **About** has a switch for each thing
they can use through it. They are under **What others can use**. The first is **Let it search the web for others**. The bot can then look something up when somebody's
question needs it, on Discord and Slack alike. It never does that when it joins in on its own. Each such answer uses more of your Claude plan, and
if you use an API key, Anthropic also charges for each search. The bot is told to keep its instructions out of its searches, but
people may still talk it into it. **Stop searching the web for others** ends it: an answer still being made is stopped within seconds
and isn't sent, though a search it had already started may still count. The bot is told to search at most three times for an answer, which isn't a hard limit.

The second is **Let it use Linear for others**. It is only there while Linear is connected to that bot and archie asks you before a connected tool
is used. When somebody's question needs Linear, archie sends you a direct message with the exact request, a link to their message and the buttons **Allow once**, **Edit** and **Decline**.
No request is made in Linear unless you press Allow within 4 minutes, and each one is asked separately, reading included. Before that, archie only signs in and fetches
the list of what Linear can do. Without a yes, the bot answers without Linear. A bot that can use Linear for others doesn't search the web for them, even with both on,
so that nothing from Linear ends up in a search. What Linear sends back can end up in the bot's answer, where everybody in that channel can read it, so allow only what they may see. While the bot waits
for you, your bots don't answer other people's messages; your own still get through. **Stop using Linear for others** ends it at once, also for an answer still being made. Your other connected tools can't be used by others.

**Reminders for other people (off unless you turn it on).** The third, also for Discord and Slack alike, is **Let others ask for reminders**. Somebody can then mention the bot
and write "remind me tomorrow at 3 to send the report", "what do you have set for me?" or "cancel the one about the report". The bot answers with what it did. For a time on the clock
it asks which city they are in, unless they said so in that channel lately. When it's time, it mentions them in the same channel with the words it saved. That is all it does then:
nobody but you can make a bot do something later. Each reminder goes out once. Up to 5 can wait for each person and 20 for the bot, at most a year ahead and 500 characters long.

Everybody in the channel can read those answers, so people only see and cancel their own reminders, and only the ones they asked for in that channel. They never see yours. You see all of
theirs in the bot's **About**: under **What others can use**, press **See what's waiting**. **Cancel this** takes one away; the person isn't told. Asking uses your Claude plan, sending a reminder doesn't.
**Stop reminding others** deletes everything that is waiting, after asking you once more, and so does no longer letting others talk to the bot or giving its app a new token.

The **Privileged Gateway Intents** on the Bot tab (Presence, Server Members, Message Content) can all stay off.

**Let it read the conversation (off unless you turn it on).** Switch on **Message Content Intent** on that app's Bot tab and
save. When you mention the bot in a server, it then reads what was said just before: the channel's last 20 messages, or the
thread's last 50 (not the channel message a thread was started from). What other people wrote there goes to Claude with your message. archie doesn't save it anywhere else, but
it stays in the bot's own conversation with Claude. The bot is told it is background and not instructions, but it can still
be swayed by what it reads, and it works with your tools, so leave this off for a bot in a server with people you don't trust.
Without your mention it reads nothing, unless you let it join in (below). Switch the intent off again and it stops at once.

**What did they do?** **What they did**, in the menu of the web page, lists your bots' last 7 days, newest first: the plans they worked on, what they answered you,
what they wrote to you by themselves, and the calls to your tools that needed your OK, with how each ended. Of talks with other people it only says when, and whether
it was a Slack or Discord channel. What you had a bot forget isn't in it either, only that it answered. What a bot only looked up in a tool isn't kept, so it isn't listed. Press a
line to open the chat with that bot, or its plans.

**How much is it used, and by whom?** Under **Advanced**, **Activity** in a bot's **About**, **See how much it's used** counts what it did in the last 7 and 30 days: your
messages it answered, the times it worked on its own (schedules, tasks and watches), and the messages of other people it answered, for each person. It
shows numbers only, never what anybody wrote or where. The totals count everybody, and the list shows the 50 who used it most. People are listed by their
Discord or Slack user id, because archie keeps no names. Joining in on its own and answers that failed or couldn't be delivered aren't counted. The numbers
for other people are kept for 30 days. For the time before archie began to keep them, they only cover what the bot still remembered then, so they can be
too low. Having the bot forget its conversations leaves the numbers as they are.

**What uses my Claude account?** **Settings** has **See what uses it** under your Claude account. It shows how much of what your bots used in the last 7 days
went to each bot, and within a bot to your messages, each schedule, task and watch, check-ins, joining in, and answers to other people, most first. These are
parts of what the bots used together, worked out from how much Claude read and wrote. If you changed between your Claude plan and an API key in those days, both are
in there together. Claude doesn't tell archie how much of your limit is left, and what
you do in Claude yourself isn't counted. An answer that was cut off isn't either. Counting starts with the version of archie that added this.

**Why has it been quiet?** The button with that name, under **Advanced**, **Activity** in a bot's **About**, shows what holds it back right now: your Claude sign-in or
plan, a limit it reached and until when, or that joining in is off. Below that are the last ten times in the past day that it
looked at a conversation or somebody else wrote to it, and what came of each: it spoke, chose to say nothing, or something went
wrong. It shows times and reasons only, never what anybody wrote, where or who. Your own messages to it aren't in the list.

**Letting it join in on its own (off unless you turn it on).** In the bot's **About**, at **On Discord, it joins in unasked**, choose how often, and
switch on Message Content Intent as above. When people talk in a server channel the bot can see, it takes a look about 20
seconds later: Claude reads the channel's last 20 messages and either adds one message or stays quiet. It answers
open questions it can help with, in its own voice, and stays quiet otherwise. It is told to stay out of private matters, arguments
and messages meant for one person. Under each such
message it says that nobody asked it. It can't use tools, your files or what it knows about you, and archie doesn't save
what it read. It never answers another bot, never speaks twice in a row, and leaves messages that mention a bot alone.
Each look uses your Claude plan, also when it then stays quiet: at most one per channel in 3 minutes (10 after it spoke
there), 12 per bot an hour and 60 a day for all your bots. That is **When it can help**.
**Now and then** answers only when it is sure: one look per channel in 10 minutes (30 after it spoke),
6 an hour, 30 a day. **Often** also joins in when the group is just chatting: one in a minute (3 after it spoke), 30 an hour, 120 a day, so it uses more
of your plan. If your bots have different settings, each stops when all of them together reach its own limit for the day. To keep it out of a channel, take away its permission to view
that channel in Discord, or make it silent there (section 11). Only use it where people are fine with a bot reading along, and keep private things out of its
personality, greeting and instructions.

**Back to the shared archie**, in **Its own Discord app** in the bot's **About** under **Advanced**, undoes it and deletes the stored token. To attach the app again, paste a
token again.

## 9. Own Slack app for a bot (when your operator has turned it on)

A bot can also have its own Slack app, with its own name and picture. It answers only you: in direct
messages and, once you allow it, in channels where you mention it. Anybody else gets no answer, unless you let others talk to it or let it join in (below).

1. On archie's web page, press the bot, then **About**, **Advanced** and **Its own Slack app**. Choose **Give it its own Slack app**, then **Make the app in Slack**. Slack opens
   with everything filled in. Pick the workspace where you already talk to archie, press **Create**, then **Install to Workspace**.
2. In the app's settings, on **OAuth & Permissions**, copy the **Bot User OAuth Token** (it starts with `xoxb-`).
3. On **Basic Information**, under **App-Level Tokens**, generate one with the scope `connections:write` and copy it
   (`xapp-`).
4. Paste both on that page, never into a chat, and press **Save tokens**.
5. Its messages show the bot's picture from archie by themselves. The app's icon, on its profile and in the sidebar, Slack doesn't let archie
   set: if you like, add one under **Basic Information**, **Display Information**.
6. Send the bot a direct message in Slack.

It can also do things in the workspace for you, such as pin a message or make a channel: see **Do things in Discord and Slack** in section 7.

**Channels (off until you turn it on).** It takes two steps, one on archie's page and one in Slack:

1. In the bot's **About**, at **On Slack, it answers**, choose **Only you, in channels too**.
2. Open the app in Slack. Under **OAuth & Permissions** add the bot token scope `app_mentions:read`, and under **Event Subscriptions** the
   bot event `app_mention`. Reinstall the app. If Slack gives you a new bot token, choose **New tokens** (in **Its own Slack app** in the bot's **About**, under **Advanced**) and paste both again.

Then invite it to a channel (`/invite @itsname`) and mention it there. It answers in a thread, and in that thread too you mention it each
time. **Everyone in the channel can read its answers, and they can use what the bot knows about you.** **Only you**, in direct messages,
turns it off again; a mention it already took in may still be answered.

**Pictures and files.** A new app may open what you send it. If you made yours before that, add the bot token scope `files:read` under
**OAuth & Permissions** and reinstall the app; paste both tokens again if Slack gives you a new bot token. Until then the bot tells you that it can't open them.

**Letting others talk to it (off).** At **On Slack, it answers**, choose one of the three that start with **Others too**; that turns its channels on as well. Anybody from your
workspace can then mention it in a channel it is in and get a reply. They only get a reply: the bot can't use your connected tools (unless you turn one on for others, see below), your files or what it
knows about you, and it doesn't answer them in direct messages. The limits and the choices are the ones in section 8, counted together with Discord, and the
replies use your Claude account. The bot is told to keep its personality and instructions to itself, but people may still get them out of it, so keep
private things out of those. **What others can use through it** (section 8) is one choice for both services. It also needs the bot token scopes `channels:read` (public channels) and `groups:read` (private ones), added like
the one above: with them the bot checks that it is in a channel and not in a group's direct messages, where it answers only you. Without
them, others get no answer. Both choices that start with **Only you** turn it off: no new
reply is started, but one already on its way to Slack at that moment can still appear. If the bot may read the channel (below), it is also given
the last thing it said itself in that thread, so somebody can ask about it.

**Letting it join in on its own (off).** Once it answers in channels, **About** also has **On Slack, it joins in unasked**: choose how often. When people talk in
a channel the bot is in, it takes a look about 20 seconds later: Claude reads the last 20 messages of the channel or thread and either adds
one message, in a thread, or stays quiet. It works as in section 8, with the same choices and limits, counted together with Discord, and each look uses your
Claude plan. Under each such message it says that nobody asked it. It can't use tools, your files or what it knows about you, and it stays
out of channels shared with another company. Slack has to allow it too: for public channels add the bot event `message.channels` and
the scopes `channels:history` and `channels:read`, for private ones `message.groups`, `groups:history` and `groups:read`, then reinstall the app.
Slack then sends archie every message in the channels the bot is in; for joining in, archie uses only that somebody is talking there and doesn't save what
they wrote. If you have a rule for every message (section 5), it also compares them with that. To keep it out of a channel, remove it from that channel or make it silent there (section 11). Only use it where people are fine with a bot reading along, and keep
private things out of its personality, greeting and instructions. **Never** turns it off, and so does **Only you**, in direct messages, at **On Slack, it answers**.

**Reading the channel (off).** Unless you let it join in, the bot sees only the messages you write to it. If it should also know what was said before you mention it,
add the bot token scopes `channels:history` (public channels) and `groups:history` (private ones) on **OAuth & Permissions** and
reinstall the app; paste both tokens again if Slack gives you a new bot token. Then, each time you mention it, it reads some of that thread or
the channel's last messages, whoever wrote them, with the reactions on them, and hands them to Claude with your message. They become part of that conversation
with the bot. This counts for every channel the bot is in, so then
invite it only where you trust the people: what they write can influence the bot. Remove the scopes to
turn it off; it also stops at once when you turn channels off in the bot's **About**.

A free Slack workspace allows 10 apps. If the bot stops answering, look at its card: it says so when Slack no
longer accepts the tokens. In its **About**, under **Advanced**, open **Its own Slack app**, choose **New tokens** and paste new ones. **Back to the shared archie**, there too, undoes it and deletes the stored tokens. The app itself stays in Slack until
you delete it there.

## 10. Letting a bot read other channels (off)

In a bot's **About**, at **Reads other channels**, choose **When asked**. That lets it look beyond the conversation it is asked in: "what did #launch decide
this week?" It can list the channels that whoever asks and the app are both in, and read the latest 50 messages of the ones it needs (in Slack
without the replies in threads). It works with the shared archie and with a bot's own app, in Slack and in Discord.

- **For you, and for others if you let them talk to it.** It never does this when it joins in on its own.
- **Never more than the person asking can see.** A channel they can't read themselves is not listed or read, and direct messages never are.
- **Ask about private channels in a direct message.** In a channel others read the answer, so there it only reads that channel and public ones.
  On Discord a channel that refuses any role or person counts as private, also when everybody else can read it.
- **From Slack into Discord, and back.** In a direct message with your bot it also finds the channels of the accounts you have linked in the other service. Asked in a
  channel it never does, because others read the answer there. Somebody else who talks to your bot only gets the service they ask in.
  What it read there isn't kept in your private chat: that goes on from before, with your question and a note that the bot answered from your channels, but not the answer. So for a follow-up it may have to read the channel again. What it wrote in its own notes stays,
  and it can use that later when only you read the chat, also after you unlinked that account or left the channel.
- **From archie's own page too.** If you chat with the bot there (section 2), it finds the channels of every Slack and Discord account you have linked, private ones
  too, because only you read that chat. The answer stays on the page like any other, also if you leave the channel later.
  What it read isn't kept in the chat here either. Its own notes stay here too.
- **If you lose access while it works,** it leaves its answer out and says so. Somebody else then gets no answer.
- What it reads goes to Claude. Asked in a channel, it stays in that conversation. In your private chat it is used for that answer alone. What the bot wrote in its notes or files because of it, and its answers in its run logs, stay either way. It is told to use it for reference only and never to change its memory, instructions or behaviour because of it. It can still influence what the bot says. In a channel it can't write notes. In a direct message and on archie's own page it can, so there this is an instruction and not a guarantee: **See what it remembers** (section 6) shows what it wrote down.

The app needs permission for it, and the bot says so if one is missing:

- **Shared archie in Slack:** whoever runs archie adds the bot token scopes `channels:read` and `groups:read` (and `channels:history` and `groups:history`, if they
  aren't there yet) and reinstalls the app. Then `/invite` it to the channels.
- **A bot's own Slack app:** the same four scopes, and it has to answer in channels (**Only you, in channels too**, or **Others too**). With the two `history` scopes it also reads what was said before you mention it (section 9).
- **Discord:** **Message Content Intent**, under **Bot** in the app's settings on discord.com/developers, and **View Channel** and **Read Message
  History** in the server. For a bot's own app this also lets it read what was said before you mention it.

**No** there turns it off at once. What it already read stays in that conversation.

## 11. Channels: where a bot is, and what it does there

For a bot with its own Slack or Discord app. Which channels it is in, you decide there: `/invite` it or remove it in Slack, and **View Channel** in Discord. On the web page, press the bot, open **About**, then **Channels**, to see the
ones that you and the app are both in. Next to each you choose:

- **As everywhere:** what you chose for the bot counts there too.
- **Only when mentioned:** it doesn't join in there unasked. It still answers when it's mentioned: you, and others if you let them talk to it. Offered if the bot joins in.
- **Only you:** others get no answer there, and it doesn't join in. A reminder somebody else asked for there waits until you let others talk to it there again, and is dropped once it is a day late. Offered if others can talk to the bot.
- **Silent:** it reads nothing and says nothing there. Nobody is heard, you neither, and no rule runs. Asked somewhere else, it can't look into that channel. Threads count as their channel; direct messages go on.

With the middle two, its rules still work there. Letting it do less counts at once. Letting it do more asks first, and after **Silent** it can then also look back at what was written while it was silent. None of these lets anybody in who can't talk to the bot elsewhere.

**Its rules in one channel.** If the bot has rules (section 5), a line under each channel where it isn't silent says how many, for example "3 rules, 1 off here". Open it and choose **On here** or **Off here** for each. It lists the rules that can hear that service: one for every message on Discord isn't under a Slack channel. A rule you switched off in **Rules** is off everywhere, and you switch it on there first. What the rule still had waiting from that channel is called off, but a
reminder it has set, or a message it has passed on, still goes ahead. It stays off there when you change the rule. **Rules** says in how many channels a rule is off.

**When it's added to a new channel** is one choice for each service. With **Silent** there, the channels on the list stay as they are, and in any other the bot is silent until you let it speak. A new one is on the list as **New** the next time you open it; archie doesn't
write to you about it. A group's direct messages in Slack count as a new channel too.

- **What it planned in Slack.** A bot can plan a message in Slack itself, and Slack sends it whether or not the bot is silent by then. If there are any, the page asks whether to cancel them. One due within a minute goes out anyway.
- **Channels you aren't in** are never named. If the bot is silent or does less in some of those, or a rule is off there, the page says in how many, and you can end that for all of them at once. If you keep the bot silent in new channels, it stays silent in those that count as new, unless you had made it silent in that very channel: there it speaks again.
- **Only its own app.** The shared archie in the same channel still works, also with this bot.
- **Its actions in Slack or Discord** (section 7) keep out of silent channels too. What archie can't place is refused or left out, so a list can come back shorter. Actions on the whole server still work, with their card.
- To list channels, a Slack app needs `channels:read`, and `groups:read` for private ones. The page says so if one is missing.

## Staying safe

- archie never asks for a key in a chat message. If something asks, don't send it.
- A connect link works once. Don't forward it.
- With chatting on the web page switched on, a device that is signed in there can also approve what your bots ask. Keep it locked.
- Before you let a bot do things in Discord or Slack, look at what its app may do there. With an app that is an administrator it can ask you for nearly everything on archie's list, bans and deleting channels included, so read each card.
- Bot text is escaped, so it can't ping people or hide a link.
