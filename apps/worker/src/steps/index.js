// What the worker does besides runs, in this order. Each makes a step: see Step in packages/core.

import digest from './digest.js';
import due from './due.js';
import guestReminders from './guest-reminders.js';
import limits from './limits.js';
import outbox from './outbox.js';
import pageFiles from './page-files.js';
import push from './push.js';
import toolCards from './tool-cards.js';
import wakeCards from './wake-cards.js';

// outbox before due: a run it holds back shouldn't use up a slot for background runs.
/** @type {import('@archie/core').CreateStep[]} */
export const STEPS = [limits, pageFiles, outbox, toolCards, wakeCards, push, guestReminders, digest, due];
