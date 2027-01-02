// What the page can ask for, once someone is signed in: see ApiHandler in packages/core. A new file is one line here.
import { claude } from './claude.js';
import { connections } from './connections.js';
import { setup } from './setup.js';
import { triggers } from './triggers.js';
import { hooks } from './hooks.js';
import { memory } from './memory.js';
import { accountRoutes } from './account.js';
import { channels } from './channels.js';
import { chat } from './chat.js';
import { digest } from './digest.js';
import { where } from './where.js';
import { suggestions } from './suggestions.js';
import { feed } from './feed.js';
import { folders } from './folders.js';
import { rules } from './rules.js';
import { search } from './search.js';
import { phone } from './phone.js';
import { planUse } from './plan-use.js';

/** @type {Record<string, import('@archie/core').ApiHandler>} */
export const API = { ...setup, ...claude, ...connections, ...triggers, ...hooks, ...memory, ...accountRoutes, ...channels, ...chat, ...digest, ...where, ...suggestions, ...feed, ...folders, ...rules, ...search, ...phone, ...planUse };
