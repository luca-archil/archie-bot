#!/usr/bin/env node
// archie-cc-run: run one bot event through Claude Code and print JSON lines on stdout:
//   {"type":"text","text":"..."}  each text block of the reply as it arrives
//   {"type":"step","step":"reads"}  what it starts to do: one of STEPS in @archie/core, nothing more about it
//   {"type":"result", ...}        the run's result (also in <bot>/runs/<id>/result.json)
// The worker execs this inside the user's sandbox, as the user's uid.
//
//   archie-cc-run --bot-dir DIR --home-dir DIR [--user-dir DIR] --event '{"kind":"message","text":"hi"}'
//                 [--run-id ID] [--resume SESSION_ID] [--max-turns N] [--max-ms MS] [--claude PATH]
//                 [--own-api-key PLACEHOLDER]   the user's own API key is added at egress; this stands in for it
//                 [--tools-dir DIR]    this bot's outside tools, mounted by sandbox/mount-tools
//                 [--tools-down a,b]   the ones of them that don't work now
//                 [--tools-ask]        each call to one waits for the person's OK
//                 [--no-web]           no searching the web, nor opening pages by itself; tools stay
//                 [--channel-dir DIR]  other people can read the reply: work in this folder, without the bot's notes
//                 [--files-dir DIR]    a folder of this bot's on no disk, where files people sent are while it works; closed to every other run
//                 [--files]            they come on stdin (../src/files.js)
//                 [--local-folders]   plain folders instead of mounted disks (local dev only)
import { parseArgs } from 'node:util';
import { runClaudeCode } from '../src/index.js';

const { values } = parseArgs({
  options: {
    'bot-dir': { type: 'string' },
    'user-dir': { type: 'string' },
    'home-dir': { type: 'string' },
    event: { type: 'string' },
    'run-id': { type: 'string' },
    resume: { type: 'string' },
    fork: { type: 'boolean', default: false },
    'max-turns': { type: 'string' },
    'max-ms': { type: 'string' },
    claude: { type: 'string' },
    'own-api-key': { type: 'string' },
    'tools-dir': { type: 'string' },
    'tools-down': { type: 'string', default: '' },
    'tools-ask': { type: 'boolean', default: false },
    'no-web': { type: 'boolean', default: false },
    'channel-dir': { type: 'string' },
    'files-dir': { type: 'string' },
    files: { type: 'boolean', default: false },
    'local-folders': { type: 'boolean', default: false },
  },
});

const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
try {
  for (const k of ['bot-dir', 'home-dir', 'event']) if (!values[k]) throw new Error(`--${k} is required`);
  const limits = {};
  if (values['max-turns']) limits.maxTurns = Number(values['max-turns']);
  if (values['max-ms']) limits.maxMs = Number(values['max-ms']);
  const result = await runClaudeCode({
    botDir: values['bot-dir'],
    userDir: values['user-dir'] ?? null,
    homeDir: values['home-dir'],
    toolsDir: values['tools-dir'] ?? null,
    toolsDown: values['tools-down'].split(',').filter(Boolean),
    toolsAsk: values['tools-ask'],
    noWeb: values['no-web'],
    channelDir: values['channel-dir'] ?? null,
    filesDir: values['files-dir'] ?? null,
    files: values.files ? process.stdin : null,
    event: JSON.parse(values.event),
    runId: values['run-id'],
    resumeSessionId: values.resume ?? null,
    fork: values.fork,
    limits,
    claudeBin: values.claude ?? 'claude',
    apiEnv: values['own-api-key'] ? { ANTHROPIC_API_KEY: values['own-api-key'] } : {},
    allowSharedFilesystem: values['local-folders'],
    onText: (text) => emit({ type: 'text', text }),
    onStep: (step) => emit({ type: 'step', step }),
  });
  emit({ type: 'result', ...result });
  process.exitCode = result.status === 'succeeded' ? 0 : 1;
} catch (err) {
  process.stderr.write(`archie-cc-run: ${err.message}\n`);
  process.exitCode = 2;
}
