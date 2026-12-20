// The start of each program when users are separated: this runs as root, becomes the program's own user, proves it cannot
// go back, and only then loads the program. argv: <name> <file>.
// Runs as root until drop() returns: import nothing else above it (every import is code that would run as root).
import { USERS, drop } from './isolate.js';

const [name, file] = process.argv.slice(2);
if (!USERS[name] || name === 'supervisor' || !file) throw new Error('drop.js: a program name and file are needed');
await drop(USERS[name]);
process.env.ARCHIE_ISOLATED = 'proven'; // only here, after the proof; the launcher removes any such name from what it passes on
// The launcher is another user and cannot signal this one: it stops it with a message, and if the launcher is gone, so is this.
process.on('message', (m) => { if (m === 'stop') process.kill(process.pid, 'SIGTERM'); });
process.on('disconnect', () => process.kill(process.pid, 'SIGKILL'));
process.argv[1] = file;
await import(new URL(`file://${file}`).href);
