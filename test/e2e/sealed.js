// Says no when these tests are started where a real service could be reached, as with `node --test test/e2e/…`.
import { networkInterfaces } from 'node:os';

/** Throws unless this process has loopback only. See run.js. */
export function requireSealed(interfaces = networkInterfaces()) {
  const open = Object.entries(interfaces).filter(([, all]) => all.some((a) => !a.internal)).map(([name]) => name);
  if (open.length) throw new Error(`the end-to-end tests only run without a network, and this process has ${open.join(', ')}: start them with npm run test:e2e`);
}
