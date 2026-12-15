import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

/** A fresh bot disk and user disk in a temp folder. */
export async function makeDisks({ agents = 'You plan meals for the user.', profile = null } = {}) {
  const base = await mkdtemp(path.join(tmpdir(), 'archie-rt-'));
  const botDir = path.join(base, 'bot');
  const userDir = path.join(base, 'user');
  await mkdir(botDir);
  await mkdir(path.join(userDir, 'profile'), { recursive: true });
  if (agents !== null) await writeFile(path.join(botDir, 'AGENTS.md'), agents);
  if (profile !== null) await writeFile(path.join(userDir, 'profile', 'index.md'), profile);
  return { base, botDir, userDir };
}

/** The text of the last tool_result blocks the model was shown. */
export function lastToolResults(input) {
  const last = input.messages.at(-1);
  return last.content.filter((b) => b.type === 'tool_result');
}
