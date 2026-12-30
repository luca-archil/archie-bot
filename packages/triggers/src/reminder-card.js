// A plain reminder in its owner's direct messages, with buttons: once more in an hour or tomorrow, or done. The database does what a press says
// (packages/db/src/reminder-press.js).
import { dayAndTime } from './time.js';

const HOUR = 60 * 60_000;
const AGAIN = [{ what: 'hour', label: 'In 1 hour', ms: HOUR }, { what: 'tomorrow', label: 'Tomorrow', ms: 24 * HOUR }];
const ACTION = /^remind:(hour|tomorrow|done):([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;
/** The most that is written under it after a press, so that all of it still fits in one message. */
const NOTE_MAX = 100;

export const reminderText = (words) => `You asked me to remind you: ${words}`;

/** next: when the same reminder comes by itself, if it does. Nothing is offered that would come about then, or later. */
export function reminderButtons(run, next, now = Date.now()) {
  const until = next ? new Date(next).getTime() - now : Infinity;
  return [...AGAIN.filter((a) => a.ms * 1.1 < until), { what: 'done', label: 'Done' }].map(({ what, label }) => ({ action: `remind:${what}:${run}`, label }));
}
/** Is there room for the buttons, and for what is written there after a press? They must be on the whole of it. */
export const fitsReminder = (surface, text) => surface.parts(text + 'x'.repeat(NOTE_MAX)).length === 1;

/** @returns {{ what: string, run: string }|null} */
export function reminderPress(action) {
  const [, what, run] = ACTION.exec(String(action ?? '')) ?? [];
  return what ? { what, run } : null;
}

/** What it says once a button was pressed. came: a row of reminder_press. */
export function reminderOver({ status, words, again, zone }) {
  const note = status === 'done' ? 'Done.' : status === 'gone' ? "That bot isn't there any more, so this won't come again."
    : status === 'late' ? 'I set nothing more: it comes by itself before that.'
    : `I'll remind you again on ${dayAndTime(again, zone)}${zone ? '' : ' (UTC)'}.`;
  return `${reminderText(words)}\n\n${note}`;
}
