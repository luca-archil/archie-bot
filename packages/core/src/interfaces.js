// Interfaces that keep the core independent of chat surfaces and model providers.
// Provider is implemented in runtime/ (feat/runtime), Surface in packages/slack.

/**
 * What a surface makes of something a person did.
 * @typedef {object} Incoming
 * @property {'message'|'command'|'press'|'overheard'} kind   command: "/archie <text>"; its answer is shown to that person only.
 *   press: of a button on a card. overheard: people are talking where a bot with its own app is, not to it; says where, and what (said) only for a bot with a rule on every message.
 *   Never routed: apps/gateway/src/own-apps.js deals with it, and only once the owner lets the bot join in
 * @property {boolean} [shared]            in a channel shared with another company, for a bot with its own app: no rule on every message is for it
 * @property {string} [whole]              all that was written, with names, for a bot with a rule on every message: for its rules alone
 * @property {string} dedupeKey           the same for every delivery of the same event
 * @property {string} surface
 * @property {string} workspaceId
 * @property {string} externalUserId
 * @property {string} [text]              messages and commands
 * @property {string} [action]            presses: the button's id, at most ACTION_MAX characters. Only something to look
 *   up: it says neither what the button does nor who may press it, and a person can send any
 * @property {object} [message]           presses: the card, as card() returned it
 * @property {string} [channelId]         messages, and commands where the service says it: where it was written
 * @property {string} [threadId]          messages only, as is the next one: the thread it is in, or starts
 * @property {boolean} [private]          nobody else can read that channel
 * @property {string} [bot]               messages only: the id of the bot the person picked where they wrote it (archie's own page). Then no name is looked for in the text
 * @property {boolean} [inReply]          messages only: true when the person wrote it as a reply to some message (a Discord
 *   reply, a Slack thread reply). Leave it out for a fresh message. The router lets a fresh channel message that names no
 *   bot go to the bot used there in the last ten minutes, and never does that for a reply, so an adapter that cannot tell
 *   must set it rather than leave it out
 * @property {boolean} [follows]          messages only: threadId is not the conversation itself but a message in it, the one that the bot's answer they reply to
 *   was for (Discord, in a channel). Whoever takes the message in looks up which conversation that message was in
 * @property {string} [answers]           messages only: the message this one is a reply to, for recent()
 * @property {boolean} [guest]            messages only: true when it isn't from the bot's owner but from somebody else in a
 *   server, on a bot's own app. Never routed: it can only get a reply without tools (apps/worker/src/guests.js)
 * @property {{ channelId: string, messageId: string }} [react]   messages only: where this very message is, for react()
 * @property {SentFile[]} [files]         messages only: what the person attached to it (sentFiles() in files.js). text may be empty then
 *
 * @typedef {object} SentFile   what a file is, never what is in it, a link to it or anything that opens it
 * @property {string} id
 * @property {string} name     made safe to show
 * @property {string} [type]   like image/png
 * @property {number} [size]
 * @property {string} [at]     the message it came with, where that isn't the one being answered
 */

/** The longest id of a button. Discord takes no more. */
export const ACTION_MAX = 100;

/** What a surface's receive() throws when a request isn't from its service. */
export class NotFromSurface extends Error {}

/**
 * A chat surface adapter (Slack, Discord, later iMessage or an app).
 * A target given to reply, post, card or dm may carry `as`, a BotIdentity (identity.js): the bot the message is from.
 * A surface that can posts it under that name and icon; one that can't posts it as archie. edit() keeps the author.
 * @typedef {object} Surface
 * @property {string} name
 * @property {readonly string[]} paths   the web paths its service posts to
 * @property {(req: { headers: object, raw: Buffer }) => Promise<Incoming|object|null>} receive   verify +
 *   normalize an incoming event. null = ignore; an object without `kind`: the JSON body to answer with, for a service's
 *   own checks. Throws NotFromSurface
 * @property {(text: string|null, incoming: Incoming|null) => object} answer   the JSON body that answers a
 *   request. text: what a command says, to that person only
 * @property {(incoming: Incoming) => object|null} [defer]   the acknowledgement to send before running the handler.
 *   Return null for an interaction that uses the normal answer(). Then finish() is used for acknowledged interactions.
 * @property {(incoming: Incoming, text: string|null, failed?: boolean, o?: { check?: () => Promise<void> }) => Promise<void>} [finish]   with defer: what
 *   answer() would have said. failed: it wasn't done, and the person has to be told, whatever they did
 * @property {(onIncoming: (m: Incoming) => Promise<string|null>, store?: object) => () => Promise<void>} [listen]   for a
 *   service that sends events over a live connection: opens it, and returns what closes it. store: { load, save }, keeps
 *   where the connection was for the next process (apps/gateway/src/live-session.js)
 * @property {(text: string) => string[]} parts   cut a long text into messages of a size it takes, at least one
 * @property {(target: object, text: string, o?: { check?: () => Promise<void> }) => Promise<object>} reply   post into a
 *   thread; returns what edit() takes. check: called before it is sent again by itself; stops that by throwing
 * @property {(message: object, text: string, o?: { check?: () => Promise<void> }) => Promise<void>} edit     replace a posted message's text. An error has
 *   `refused: true` if it surely wasn't done; otherwise it may have been
 * @property {(target: object, text: string, o?: { check?: () => Promise<void> }) => Promise<void>} whisper   post in a thread so only one person sees it
 * @property {(target: object, o?: { check?: () => Promise<void> }) => Promise<() => Promise<void>>} [working]   show that the bot is at work in that thread
 *   (Slack: "is thinking…", Discord: typing) until the returned stop() is called. Throws when it can't show it; a
 *   surface without it, or whose working() threw, gets an "On it…" message instead. stop() never throws. check: called each
 *   time it is shown again; what it throws ends that for good
 * @property {boolean} [steps]   it shows what the bot is doing as it goes (one of STEPS in steps.js), read from runs.doing: the worker keeps that up to date for its runs only
 * @property {boolean} [whispersByDm]   it can't do that in a channel: a whisper is a direct message
 * @property {(target: { channelId: string }, text: string, o?: { check?: () => Promise<void> }) => Promise<object>} post   into
 *   a channel, in no thread; returns what edit() takes
 * @property {(target: object, text: string, buttons: Button[], o?: { check?: () => Promise<void>, look?: CardLook }) => Promise<object>} card   a
 *   message with buttons, to a channel, a thread or (externalUserId) a person; returns what edit() takes, and edit()
 *   takes the buttons away. look: the same card in parts, for a surface that draws cards itself (archie's own page), which keeps it no longer than the buttons; the others show the text
 * @property {(at: { channelId: string, messageId: string }, name: string, o?: { check?: () => Promise<void> }) => Promise<void>} [react]   put a
 *   standard emoji (its short name, emoji.js) on the message that started a run, as a person would. Only that message. Slack needs the reactions:write scope
 * @property {(to: object, o?: { check?: () => Promise<void> }) => Promise<{ list: { name: string, shown: string }[], tell?: string }>} [emojis]   the custom emoji a bot can
 *   use there. react() takes one of these instead of a name; shown: how it is written in a message. tell: what the bot should know of what is missing. The names are other people's words
 * @property {(userRef: object, text: string, o?: { check?: () => Promise<void> }) => Promise<object>} dm   check: also before the message itself, if something is sent first
 * @property {(to: object, file: SentFile, o?: { check?: () => Promise<void> }) => Promise<Buffer>} [file]   what is in a file that came with the message being answered (to.react), or with
 *   one that recent() gave from the same place. At most FILE_LIMITS.bytes. Asked for one run and never stored. What it throws may carry `tell`, a few words on why not. Slack needs files:read
 * @property {(to: object, at: string, o?: { check?: () => Promise<void> }) => Promise<SentFile[]>} [filesAt]   next to file: the files of one message there as the platform has it now. Asked
 *   right before Claude is started. None, or an error, and those that came with it are not given
 * @property {(to: object, o?: { check?: () => Promise<void>, files?: SentFile[], since?: number|null }) => Promise<string|null>} [recent]   for a run started by a mention in a
 *   channel: what was said there before it (the thread, or else the channel's last messages), as background text for the
 *   bot's prompt; in a direct message, only what the bot can't know yet: what was replied to and reacted to, never from before `since` (when it last had to forget, in ms) unless they reply to that very message. Null when there is nothing. Read only then and never stored. Throws when refused
 *   (Slack without channels:history, groups:history or mpim:history); the run goes on without it. files: those that came with these messages are
 *   added to it, and the text names them by their place in it, from 1 (fileMarks() in files.js)
 *   On archie's own page: the web page the owner sent along with that message, if any
 * @property {boolean} [recentIsOutside]   next to recent: what it gives was written by anybody, not by people in that chat. The bot counts as one with a tool from then on (talk.js)
 * @property {() => Promise<void>} [current]   next to recent, where the bot's place there, or its leave to read, can be taken away: throws if it has been. Asked
 *   right before Claude is given what recent() read; if it throws, Claude is given none of it
 * @property {(to: object, o?: { check?: () => Promise<void> }) => Promise<{ channels: { id: string, name: string, place?: string, private: boolean }[], more: boolean, lacks: string[] }>} [channels]
 *   for a bot whose owner lets it read channels (bots.read_channels): the ones both the bot and to.externalUserId, whoever asks, can read. Asked in a channel, where others read the
 *   answer: only that one and those everybody there could read anyway. more: there are more than it looked at; lacks: permissions of the app without which some are missing.
 *   Asked in another service, where nobody else reads the answer: `to` has private: true, no channelId, and their account of this surface; as in a direct message.
 *   This and the next two go together, and are the only way to them. What they throw may carry `tell`, a sentence for the bot about what is wrong
 * @property {(to: object, id: string, o?: { check?: () => Promise<void>, last?: () => Promise<void>, room?: number }) => Promise<string|null>} [readChannel]   the latest messages of one that channels()
 *   would give, looked up again, as background text of at most about `room` characters; null: nothing there. o.last is asked right before every request of it
 * @property {(to: object, ids: string[], o?: { check?: () => Promise<void> }) => Promise<void>} [stillReads]   right before Claude is given them, and before each request
 *   that sends what it made of them (as o.last there): throws unless all can still be read
 * @property {(to: { workspaceId?: string, channelId?: string, bot: string }) => string} [chatUrl]   the address that opens the direct message with the bot there, for a notification on a
 *   phone (apps/worker/src/steps/push.js). From archie's own page if it begins with /. Without it the page opens
 */
export const SURFACE_METHODS = Object.freeze(['receive', 'answer', 'parts', 'reply', 'post', 'card', 'edit', 'whisper', 'dm']);

/**
 * @typedef {object} CardLook   what a card asks, in parts: together they say all that its text says. Every value is as it may be shown, to the letter: nothing in it is read as formatting
 * @property {string} title
 * @property {string} [before]
 * @property {{ name?: string, value: string, deep?: number }[]} box   exactly what a yes sends or saves. deep: how far inside the ones above it, 1 to 3
 * @property {string[]} after   what a yes means
 *
 * @typedef {object} Button
 * @property {string} action   see Incoming.action
 * @property {string} label
 * @property {'primary'|'danger'} [style]
 */

/**
 * One "/archie <name> …": a file in apps/gateway/src/commands, and a line in its index.js. The router keeps `answer`
 * and queues `chore` in one statement, so those happen once. But a command that arrives twice can run twice: what it
 * writes itself must come to the same when done again with the same `requestId`.
 * @typedef {object} Command
 * @property {string} name
 * @property {boolean} [availableWhenClosed]   available to invited people when bot execution is off
 * @property {boolean} [privateLink]   issue a fresh private link on each command delivery
 * @property {boolean} [needsMachine]   false for commands available before provisioning
 * @property {string[]} [aliases]
 * @property {string} help   its lines in the help text
 * @property {(o: { user: object, args: string, bots: object[], db: object, requestId: string, origin: string, connect: (accountSettings?: boolean) => Promise<string|null> }) => Promise<CommandResult>} run
 *   bots: the person's own. The answer goes to that person only
 *
 * @typedef {object} CommandResult
 * @property {string} answer
 * @property {boolean} [secret]   do not store the answer
 * @property {{ kind: string, args: object }} [chore]   for the worker
 * @property {(tx: object) => Promise<{ answer: string }>} [change]   instead of an answer: what it changes here. Saved together with the delivery, or not at all, so one sent again changes nothing
 */

/**
 * What buttons do: a file in apps/gateway/src/presses, and a line in its index.js. The same press is handed over once,
 * but two quick clicks are two presses, and anyone can send any `action`: check in one statement that it is this
 * `user`'s and hasn't been done. It has the 3 seconds in which a service wants its answer.
 * @typedef {object} Press
 * @property {string} name
 * @property {(action: string) => boolean} handles
 * @property {(o: { user: object, action: string, message: object, db: object }) => Promise<string|null>} run   what the card
 *   says from now on, without its buttons. null: leave it
 * @property {(action: string) => boolean} [opensForm]   this button opens a form over the chat (apps/gateway/src/forms) instead, where the service has them
 * @property {(o: object) => Promise<object|null>} [form]   that form, for what run() gets. null: there is nothing to open
 */

/**
 * Something the worker does besides runs: a file in apps/worker/src/steps that makes one, and a line in its index.js.
 * Every part is optional. There is one database connection, so a claim is one statement. One that throws is logged, and
 * stops nothing. `run` is { id, user_id, bot_id, trigger_kind, trigger_id, event, reply_to, to, attempts }; `to` is where
 * its answer goes: reply_to, or for a background run the bot's home_channel.
 * @typedef {(o: { db: object, surfaces: Record<string, Surface>, origin: string, log: (event: string, fields?: object) => void,
 *   provisioner: object|null, allowed: (who: { surface: string, externalUserId: string }) => boolean, watchAllowed: (who: { surface: string, externalUserId: string }) => boolean, practises?: boolean }) => Step} CreateStep   practises: can the worker do practice runs. allowed: the invite list. A
 *   step asks it before doing anything for someone outside a run; for a user's id, isInvited() in @archie/web/access
 *
 * @typedef {object} Step
 * @property {string} name
 * @property {() => Promise<void>} [tidy]   on every poll, also while bots are switched off: dropping what is too old to keep
 * @property {() => Promise<void>} [tick]   on every poll. Runs wait for it, so anything slow goes
 *   on without being awaited
 * @property {(run: object) => Promise<{ notBefore: Date, quotaEpoch?: number }|{ reply: string }|void>} [beforeRun]   a date puts the run back until then. A
 *   background run put back doesn't hold up the bot's newer messages. A reply finishes the run without starting Claude.
 * @property {(run: object) => Promise<boolean>} [ready]   looked at again right before the bot is started, after everything slow. Not true, or
 *   an error: it isn't started, and this step's beforeRun is asked once more. Must be quick and change nothing
 * @property {(run: object, result: { status: 'succeeded'|'failed'|'cancelled', reason: string|null }) => Promise<void>} [afterRun]   when it
 *   is over and saved, once at most. result: what the bot's run gave, or only these two if it gave nothing. cancelled: the
 *   bot never started, because its person isn't invited ('not invited'), the chat service is gone ('no such surface') or
 *   the bot was deleted ('bot deleted')
 */

/**
 * Web routes: a file in apps/web/src/api, and a line in its index.js: { 'POST /api/x': handler }. Only ever for the
 * signed-in person: ids in `body` are checked against `user`.
 * claim: throws once the person's session or place on the list is over. The server asked after reading the body; ask again after waiting for
 * anything, before the work that counts.
 * @typedef {(user: { id: string }, body: object, o: { db: object, onboarding: object, connections: object|null, origin: string, claim: (tx?: object) => Promise<void> }) => Promise<object>} ApiHandler
 */

/**
 * A model provider: one model turn per call. The runtime owns the loop (tools, budgets, run logs),
 * so a new provider only translates between these neutral shapes and its own API.
 *
 * Neutral message: { role: 'user' | 'assistant', content: Block[], native?: { provider, content } }
 *   Block: { type: 'text', text } | { type: 'tool_call', id, name, input }
 *        | { type: 'tool_result', id, content: string, isError?: boolean }
 *   native: the provider's own content for an assistant turn, replayed verbatim to the same provider
 *           (e.g. Anthropic thinking blocks must come back unchanged).
 * Neutral tool: { name, description, inputSchema }  (JSON Schema)
 *
 * @typedef {object} Provider
 * @property {string} name
 * @property {(input: { system: string, messages: object[], tools: object[], signal?: AbortSignal }) => Promise<ProviderTurn>} step
 *   `signal` aborts when the run's time budget is up: cancel the request.
 */

/**
 * @typedef {object} ProviderTurn
 * @property {object[]} content     neutral blocks (text, tool_call)
 * @property {object} [native]      { provider, content } to store on the assistant message
 * @property {'end' | 'tool_use' | 'max_tokens' | 'refusal' | 'pause'} stopReason
 * @property {{ inputTokens: number, outputTokens: number, cacheReadTokens?: number, cacheWriteTokens?: number }} usage
 * @property {string} [model]       the model that answered (may differ after a server-side fallback)
 * @property {string} [detail]      e.g. a refusal category
 */
export const PROVIDER_METHODS = Object.freeze(['step']);

/**
 * Throws if `impl` lacks any of `methods`. Used by registries so a half-built adapter fails at startup.
 * @param {string} kind
 * @param {object} impl
 * @param {readonly string[]} methods
 */
export function assertImplements(kind, impl, methods) {
  if (!impl || typeof impl !== 'object') throw new TypeError(`${kind}: expected an object`);
  if (typeof impl.name !== 'string' || !impl.name) throw new TypeError(`${kind}: missing name`);
  const missing = methods.filter((m) => typeof impl[m] !== 'function');
  if (missing.length) throw new TypeError(`${kind} "${impl.name}": missing ${missing.join(', ')}`);
  return impl;
}
