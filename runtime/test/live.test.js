// Optional: the memory scenario against the real Anthropic API. Skipped unless ARCHIE_LIVE_TEST=1
// (needs credentials: `ant auth login` or ANTHROPIC_API_KEY). Costs a few cents per run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { runBot, createAnthropicProvider } from '@archie/runtime';
import { makeDisks } from './helpers.js';

const live = process.env.ARCHIE_LIVE_TEST === '1';

test('live: Claude remembers a fact in run 1 and uses it in run 2', { skip: !live && 'set ARCHIE_LIVE_TEST=1 to run' }, async () => {
  const { botDir, userDir } = await makeDisks();
  const budget = { maxTurns: 10, maxMs: 3 * 60_000 };
  const run1 = await runBot({
    allowSharedFilesystem: true,
    botDir, userDir, budget, provider: createAnthropicProvider(),
    event: { kind: 'message', text: "Remember for next time: I'm vegetarian." },
  });
  assert.equal(run1.status, 'succeeded', run1.error ?? run1.reason);
  assert.match(await readFile(path.join(botDir, 'memory', 'index.md'), 'utf8'), /vegetarian/i);

  const run2 = await runBot({
    allowSharedFilesystem: true,
    botDir, userDir, budget, provider: createAnthropicProvider(),
    event: { kind: 'message', text: 'Suggest one dinner for tonight, and say which of my dietary needs it respects.' },
  });
  assert.equal(run2.status, 'succeeded', run2.error ?? run2.reason);
  assert.match(run2.reply, /vegetarian|veggie|meat-free|plant/i);
});
