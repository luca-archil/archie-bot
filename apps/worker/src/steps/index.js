// What the worker does besides runs, in this order. Each makes a step: see Step in packages/core.

import due from './due.js';
import limits from './limits.js';

/** @type {import('@archie/core').CreateStep[]} */
export const STEPS = [limits, due];
