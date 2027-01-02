// What people can do with "/archie <name> …", in the order of the help text. See Command in packages/core.
import create from './new.js';
import list from './list.js';
import edit from './edit.js';
import settings from './settings.js';
import behaviour from './behaviour.js';
import tools from './tools.js';
import alone from './alone.js';
import suggestions from './suggestions.js';
import stop from './stop.js';
import undo from './undo.js';
import remove from './delete.js';
import deleteAccount from './delete-account.js';
import connect from './connect.js';
import signIn from './sign-in.js';
import schedule from './schedule.js';
import task from './task.js';
import watch from './watch.js';
import memory, { forgetCommand as forget } from './memory.js';

export const COMMANDS = [create, list, stop, settings, behaviour, tools, alone, suggestions, edit, undo, remove, connect, signIn, deleteAccount, schedule, task, watch, memory, forget];
