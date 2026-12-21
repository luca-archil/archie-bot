// Acceptance tests written ahead of Slack managed apps, step A, from the design and the step A brief (not from the code).
// Each file skips, visibly, until its module lands. SLACK_MANAGED_ROOT points them at another checkout.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { test } from 'node:test';

export const root = process.env.SLACK_MANAGED_ROOT ?? fileURLToPath(new URL('../..', import.meta.url));
// A mistyped override must not pass by checking nothing.
if (process.env.SLACK_MANAGED_ROOT && !existsSync(join(root, 'packages/slack'))) throw new Error(`SLACK_MANAGED_ROOT has no packages/slack: ${root}`);

export async function load(name) {
  const file = join(root, 'packages/slack/src/managed', `${name}.js`);
  if (!existsSync(file)) {
    const skip = `packages/slack/src/managed/${name}.js has not landed`;
    test(`slack managed: ${name} is waiting for its module`, { skip }, () => {}); // so the totals say a skip
    return { skip, mod: {} };
  }
  return { skip: false, mod: await import(pathToFileURL(file)) };
}
