// Pop-up forms: what opens in Slack or Discord over the chat, filled in and sent back.
//
// This is the part of the Surface contract that forms add. It is written here and not in packages/core because that is copied into the
// machines bots run on, which know nothing of forms. Both methods are optional and go together; a surface without them has no forms, and
// the command says what to type instead.
//
//   surface.opens(incoming) -> boolean             can a form be opened in answer to this very command or press of a button? Asked before anything else is done.
//   surface.open(incoming, form) -> Promise<body>  opens it. body is what the service's request is answered with. There are three seconds, from the command or press on.
//
// What a person sends comes back from receive() as an Incoming of kind 'form' with form (the id below) and values (field id -> text, or the id of what was picked). Its
// answer is given like a command's, and answer() gets as a third argument what is wrong with which field, for a service that can show that
// in the form, and as a fourth a link to show as a button under it (finish() gets that as o.link). A field the service couldn't show, or that a person left alone, may be missing from values: it is not changed.
//
// The id and the values come from outside: whoever sends them is looked up again, and the bot must be theirs.
import always from './always.js';
import approval from './approval.js';
import behaviour from './behaviour.js';
import settings from './settings.js';
import tools from './tools.js';

/**
 * @typedef {object} Field
 * @property {string} id      a-z only
 * @property {string} label   at most 45 characters
 * @property {string} [hint]  at most 100
 * @property {string} value   what it says now. Empty with options: nothing is picked yet, and nothing has to be
 * @property {number} [max]   the most characters it takes
 * @property {{ id: string, label: string, hint?: string }[]} [options]   one of these is picked instead of something typed: value is its id. At most 25, a label and a hint at most 75 characters
 * @property {boolean} [several]  with options: any number of them, also none. value then, and what is sent: their ids, with a space between
 * @property {boolean} [lines]    may have several lines
 * @property {boolean} [required]
 *
 * @typedef {object} Form
 * @property {string} id      at most 100 characters: what was opened, to be looked up when it is sent
 * @property {string} title
 * @property {Field[]} fields   one to five; four with a note
 * @property {string} [note]    said below them. Ours, not somebody's words: it may be shown with markup
 *
 * @typedef {object} FormKind
 * @property {(id: string) => boolean} handles
 * @property {boolean} [connects]   only for those who may connect their own tools
 * @property {(o: { user: { id: string }, id: string, values: Record<string, string>, bots: object[], db: object, tools?: object|null, surface: string, workspaceId: string, actor: string }) =>
 *   Promise<{ answer?: string, errors?: Record<string, string>, chore?: { kind: string, args: object }, save?: (tx: object) => Promise<{ answer: string, chore?: object }> }>} submit
 *   surface, workspaceId, actor: where it was sent, and which account there sent it.
 *   save: for what the gateway changes itself. It gets the transaction that also asks whether they may and keeps the delivery.
 * @property {(o: object) => Promise<{ label: string, tool: { name: string, was: string, bot: string } } | null>} [link]   gets what submit gets, and its answer: the button to the private page that goes with the answer
 */

/** @type {FormKind[]} */
export const FORMS = [settings, behaviour, tools, approval, always];
