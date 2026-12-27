# Surface contract kit

Every chat platform plugs in behind `Surface` (`packages/core/src/interfaces.js`). `contract.js` is one suite that any
implementation must pass. It knows nothing of Slack or Discord: an **adapter** tells it how to send a signed event into
the surface and how to look at what the surface posted. It runs on the surface's own fake, with no keys and no network
(`npm test` includes it). archie's own page has two tables for a service, so its adapter runs on the test database. No call leaves the machine: Discord's fake listens on loopback.

Today: `slack.test.js`, `discord.test.js` and `web.test.js` (archie's own page).

## What it checks

- **shape**: every `SURFACE_METHODS` entry, `name`, `paths`, optional methods are functions, `parts()` loses nothing.
- **receive, who may speak**: a bad, old, early, foreign-key or unsigned request throws `NotFromSurface` and never
  becomes an `Incoming`; the service's own check is answered with a body that has no `kind`.
- **receive, Incoming**: DM and mention (private or not, text without the mention, thread, `react`), command, thread
  that already exists, `dedupeKey` equal on a second delivery and different for another event, JSON-safe, `&<>`
  arrive as typed, and bots, edits, joins, other apps, other commands are ignored.
- **presses**: the Incoming names the card exactly as `card()` returned it, any id is passed on as given, ids over
  `ACTION_MAX` are not presses, and `edit(press.message)` turns the card into plain text.
- **reply in place**, `post` in no thread, `edit` touches one message, `as` is shown or dropped but never fails,
  `refused: true` on errors that surely did nothing.
- **check**: a "too many requests" answer is waited out once; `check()` throwing stops the second try with nothing
  sent; `card()` and `dm()` ask `check()` before the message itself.
- **cards**: thread, channel, person; `edit` removes the buttons; long text keeps its buttons; no buttons or a long id is
  refused before anything is sent; `single` is one message or refused, never half.
- **whisper** (to one person only, a DM if `whispersByDm`), **dm**, optional **react** (only `REACTIONS`) and
  **working** (`stop()` never throws).
- beyond the written contract: a text cannot ping everyone.

Checks that need something the contract leaves optional (signed web requests, the service's own check, rooms and mentions, threads, rate-limit answers, refusing an empty card, reactions, `working`, a way to see pings) run only when the adapter says it can (`can`, below); otherwise they show as **skipped**, never as passed. Invariants every surface must meet always run.

Tests marked `todo` are findings: the contract is silent and surfaces differ. They show in the report, but do not fail.

## Running a new platform

1. Write `adapters/<name>.js` exporting `async make()`. Build the real surface on its own fake (as
   `packages/<name>/test` does), and return:

   | field | what |
   | --- | --- |
   | `surface`, `stop()` | the Surface; stop closes sockets |
   | `user()`, `allow(user)` | a fresh external user id the service accepts; let the surface write to them first |
   | `room` | `{ channelId }` of a channel the bot can post in |
   | `forged()` | `{ why: request }`, requests that are not from the service; `receive` must throw `NotFromSurface` for each |
   | `receive(request)` | `surface.receive` with `{ headers, raw }` made from your request |
   | `handshake` | `{ request(), check(result) }`: the service's own check and what answers it |
   | `hear(what, { user, text })` | `what` is `dm`, `mention` or `command`; returns `{ incoming, request, again() }` (`again` = same event delivered again). A surface with a live connection (`listen`) feeds the fake and waits for `onIncoming` |
   | `hearInThread({ user, text })` | an Incoming in a thread that exists |
   | `press(user, action, ref)` | a press on the card `ref`, as an Incoming (or `null`) |
   | `ignored` | `{ why: async (card) => true }`: each must have produced nothing |
   | `seen(ref)` | `{ text, buttons: [{ action, label }], edits }` of a posted message, as a person reads it |
   | `inConversation(ref, incoming)`, `topLevel(ref)` | placement: the thread (Slack) or inline (Discord) for the first; in no thread for the second |
   | `audiences(text)` | `'room'`, `'dm:<user>'` or `'only:<user>'` for each message that holds the text |
   | `reactionsOn(at)`, `count()`, `slowDown(n)`, `ghost(room)` | reactions on a message, how many messages exist, the next *n* calls get "too many requests", a ref to a message that is not there |
   | `pinging` | `{ text, pinged() }` a text that would ping people on this service, and whether any message did |
   | `shown(request, user)` | what that person saw of a deferred answer to the command |
   | `showStatus()` | turn on whatever lets `working()` succeed |

   `can`: `{ twoStepDm (a separate request opens the DM), mention, handshake, forged, retry, refusesEmptyCards, working, pinging, plainCommand, maxActionId }`, each `true` when the
   service has it; left out means off, and those checks show as skipped. **Minimal adapter** (`can: {}`, see
   `slack-minimal.test.js`): `surface`, `stop`, `user`, `allow`, `room` (a channel the bot can post in), `hear('dm')`,
   `hear('command')`, `press`, `pressAgain`, `ignored`, `seen`, `inConversation`, `topLevel`, `audiences`, `count`,
   `sends`, `opens`, `ghost`, `breakNext`, `mark`, `toldPrivately`, `ephemeral`, `shown`, `shownPrivately`,
   `statusTrace`, `stoppedWorking`. The suite always needs a channel to post in, and direct messages; a surface with
   neither is not covered yet. Hooks beyond the table:
   `sends()` counts requests that post (rate-limited ones too), `opens()` those that open a direct message, `breakNext(n)`
   makes the next requests fail with an unclear outcome (a 500), `ephemeral(body)` says an answer is shown to nobody
   else, `shownPrivately(request)` that the deferred answer and its follow-ups were made for that person alone,
   `mark()` / `toldPrivately(mark, user)` that what was said after the mark went to that person alone,
   `pressAgain(incoming)` delivers the same press once more, `statusTrace()` / `stoppedWorking()` what `working()` showed.
   A surface with forms (`opens` and `open`, see `apps/gateway/src/forms/index.js`) also gives `formShown(body)` (the form as the person sees it, with `values`; of a field with `options` the id of the one picked, with `several` the ids, with a space between),
   `submit(user, shown, values)` and `submitElsewhere(user, shown)` (for another app), both as requests.
   `hearInThread` returns `{ incoming, expected: { channelId, threadId } }` from the raw fixture. `hear('command', { plain: true })`
   is a command the service answers in place (no deferred answer), when `can.plainCommand`.

2. Add `test/surface-contract/<name>.test.js`:

   ```js
   import { contract } from './contract.js';
   import { make } from './adapters/<name>.js';
   contract('<name>', make);
   ```

3. `node --test test/surface-contract/<name>.test.js`. Red means the surface breaks the contract, or the contract needs
   a sentence: do not loosen a test to pass.

`npm test` picks up `test/surface-contract/*.test.js` by itself.

## Findings (not fixed here, product code is not touched)

- **F1: `card()` option `single`** is used by `apps/worker/src/steps/tool-cards.js` and handled by Discord only; the
  `Surface` typedef lists `check` alone. Slack ignores it (a long card is one message with several blocks, so it holds
  anyway). Add `single` to the typedef. Tested as "one message, or refused before anything is sent".
- **F2: who a surface may write to first.** Slack refuses `dm()` and `card({ externalUserId })` unless the person is on
  `allowed` (`refused: true`); Discord opens a DM with any id. The contract is silent. Either say in `interfaces.js`
  that the caller guarantees it, or give `createDiscord` the allow list as Slack has. `todo` test.
- **F3: `answer(null)`**: Slack gives `{}` (nothing shown), Discord gives "That didn't work. Try again." as an
  answer. The contract does not say what null means; the test only requires a JSON body.
