// What the page can ask for, once someone is signed in: see ApiHandler in packages/core. A new file is one line here.
import { claude } from './claude.js';
import { setup } from './setup.js';
import { triggers } from './triggers.js';

/** @type {Record<string, import('@archie/core').ApiHandler>} */
export const API = { ...setup, ...claude, ...triggers };
