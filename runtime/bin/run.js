#!/usr/bin/env node
// Run a bot once, locally, against real folders. Uses the Anthropic API (needs credentials:
// `ant auth login` or ANTHROPIC_API_KEY in your shell; never put a key in a file here).
//
//   node runtime/bin/run.js --bot-dir ./tmp/bot [--user-dir ./tmp/user] [--kind message] [--local-folders] "text"
//
// Prints the reply; the full log is in <bot-dir>/runs/<run id>/.
import { parseArgs } from 'node:util';
import { loadConfig } from '@archie/core';
import { runBot, createAnthropicProvider } from '@archie/runtime';

const { values, positionals } = parseArgs({
  options: {
    'bot-dir': { type: 'string' },
    'user-dir': { type: 'string' },
    kind: { type: 'string', default: 'message' },
    // Local folders aren't separate mounted disks: allow that, for a trusted machine only.
    'local-folders': { type: 'boolean', default: false },
  },
  allowPositionals: true,
  strict: true,
});
if (!values['bot-dir'] || positionals.length !== 1) {
  console.error('usage: run.js --bot-dir DIR [--user-dir DIR] [--kind message|schedule|task|watch] [--local-folders] "text"');
  process.exit(2);
}

const { runtime } = loadConfig();
const result = await runBot({
  botDir: values['bot-dir'],
  userDir: values['user-dir'] ?? null,
  provider: createAnthropicProvider({ model: runtime.model, effort: runtime.effort }),
  event: { kind: values.kind, text: positionals[0] },
  allowSharedFilesystem: values['local-folders'],
});
console.log(result.reply);
console.error(`[${result.status}${result.reason ? `: ${result.reason}` : ''}] run ${result.runId}, ${result.turns} turns, ` +
  `${result.usage.inputTokens} in / ${result.usage.outputTokens} out tokens` + (result.error ? `, error: ${result.error}` : ''));
process.exitCode = result.status === 'succeeded' ? 0 : 1;
