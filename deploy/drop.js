// The start of each program when users are separated: this runs as root, becomes the program's own user, proves it cannot
// go back, and only then loads the program. argv: <name> <file>.
import { pathToFileURL } from 'node:url';
import { USERS, drop } from './isolate.js';

const [name, file] = process.argv.slice(2);
if (!USERS[name] || name === 'supervisor' || !file) throw new Error('drop.js: a program name and file are needed');
await drop(USERS[name]);
process.argv[1] = file;
await import(pathToFileURL(file).href);
