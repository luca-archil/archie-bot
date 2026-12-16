// What people can do with "/archie <name> …", in the order of the help text. See Command in packages/core.
import create from './new.js';
import list from './list.js';
import remove from './delete.js';

export const COMMANDS = [create, list, remove];
