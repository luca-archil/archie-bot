// Acceptance tests written ahead of Slack managed apps, step A, from the design and the step A brief (not from the code).
// Each file skips, visibly, until its module lands. SLACK_MANAGED_ROOT points them at another checkout.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const root = process.env.SLACK_MANAGED_ROOT ?? fileURLToPath(new URL('../..', import.meta.url));

export async function load(name) {
  const file = join(root, 'packages/slack/src/managed', `${name}.js`);
  if (!existsSync(file)) return { skip: `packages/slack/src/managed/${name}.js has not landed`, mod: {} };
  return { skip: false, mod: await import(pathToFileURL(file)) };
}
