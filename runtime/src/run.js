// One run of a bot: wake on an event, loop model turns and tool calls until the model is done or the
// budget runs out, log everything under runs/<id>/ on the bot's disk, and return the reply.
// The control plane makes sure only one run per bot happens at a time (runs_one_running_per_bot_idx).
import { randomBytes } from 'node:crypto';
import { assertImplements, PROVIDER_METHODS, TRIGGER_KINDS } from '@archie/core';
import { createScope, BOT_ROOT } from './scope.js';
import { TOOL_DEFS, runTool } from './tools.js';
import { buildSystemPrompt, eventMessage } from './prompt.js';

export const DEFAULT_BUDGET = Object.freeze({
  maxTurns: 25, // model calls per run
  // Input (incl. cached) + output tokens, summed over the run's model calls. A threshold, not a hard
  // cap: once reached, no new model call or tool call starts, but a turn already in flight can cross it.
  maxTokens: 400_000,
  // Wall clock for the whole run. Cooperative: checked before every model call, tool call, prompt file
  // and search entry, and the model request is aborted at the deadline. One slow filesystem call is
  // not interrupted; a hard kill belongs to the worker that supervises the sandbox.
  maxMs: 10 * 60_000,
});

export const REPLIES = Object.freeze({
  refusal: "I can't help with that one.",
  budget: 'I ran out of time on this one before finishing. Ask me to pick it up again if you still need it.',
  max_tokens: 'My answer got too long and was cut off. Try asking for a shorter version.',
  error: 'Something went wrong on my side and I could not finish this.',
});

const RUN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * @param {object} opts
 * @param {string} opts.botDir                real path of the bot's disk (/mnt/archil/bot in a sandbox)
 * @param {string|null} [opts.userDir]        real path of the user's profile disk
 * @param {import('@archie/core').Provider} opts.provider
 * @param {{ kind: string, text?: string }} opts.event
 * @param {string} [opts.runId]
 * @param {Partial<typeof DEFAULT_BUDGET>} [opts.budget]
 * @param {() => Date} [opts.now]
 * @param {boolean} [opts.allowSharedFilesystem]  local dev and tests only: see scope.js
 * @returns {Promise<RunResult>}
 *
 * @typedef {object} RunResult
 * @property {string} runId
 * @property {'succeeded' | 'failed'} status   matches RUN_STATUSES in @archie/core
 * @property {null | 'refusal' | 'budget' | 'max_tokens' | 'error'} reason  why it failed
 * @property {string} reply                    what to send back to the user
 * @property {number} turns
 * @property {{ inputTokens: number, outputTokens: number, cacheReadTokens: number, cacheWriteTokens: number }} usage
 * @property {string|null} error
 */
export async function runBot({ botDir, userDir = null, provider, event, runId, budget = {}, now = () => new Date(), allowSharedFilesystem = false }) {
  assertImplements('Provider', provider, PROVIDER_METHODS);
  if (!event || !TRIGGER_KINDS.includes(event.kind)) throw new TypeError(`event.kind must be one of ${TRIGGER_KINDS.join(', ')}`);
  if (event.text !== undefined && typeof event.text !== 'string') throw new TypeError('event.text must be a string');
  const limits = { ...DEFAULT_BUDGET, ...budget };
  const deadline = Date.now() + limits.maxMs;
  runId ??= newRunId(now());
  if (!RUN_ID_RE.test(runId)) throw new TypeError(`bad runId "${runId}"`);

  const scope = await createScope({ botDir, userDir, allowSharedFilesystem });
  // Run logs go through the scope too (no links followed). The folder must be new, and all three
  // files are created inside the handle we made it with, so they stay together even if the folder
  // is moved mid-run.
  let logDir;
  let transcript;
  try {
    logDir = await scope.makeDirExclusive(`${BOT_ROOT}/runs/${runId}`, { system: true });
    transcript = await scope.openFileAt(logDir, 'transcript.jsonl', { write: true, append: true, exclusive: true });
  } catch (err) {
    await logDir?.close();
    await scope.close();
    throw err;
  }
  const writeLog = async (name, data) => {
    const fh = await scope.openFileAt(logDir, name, { write: true, exclusive: true });
    try {
      await fh.writeFile(JSON.stringify(data, null, 2));
    } finally {
      await fh.close();
    }
  };
  const log = (entry) => transcript.appendFile(JSON.stringify(entry) + '\n');

  const startedAt = now();
  const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const result = { runId, status: 'failed', reason: 'error', reply: REPLIES.error, turns: 0, usage, error: null };
  const stopForBudget = () => Object.assign(result, { reason: 'budget', reply: REPLIES.budget });
  const overTokens = () => usage.inputTokens + usage.outputTokens >= limits.maxTokens;

  try {
    await writeLog('event.json', { runId, event, startedAt });
    const system = await buildSystemPrompt(scope, { deadline });
    const messages = [{ role: 'user', content: [{ type: 'text', text: eventMessage(event, { runId, now: startedAt }) }] }];
    await log({ type: 'message', message: messages[0] });

    loop: for (;;) {
      if (result.turns >= limits.maxTurns || overTokens() || Date.now() >= deadline) {
        stopForBudget();
        break;
      }

      const turn = await withDeadline((signal) => provider.step({ system, messages, tools: TOOL_DEFS, signal }), deadline);
      if (turn === TIMED_OUT) {
        stopForBudget();
        break;
      }
      result.turns++;
      addUsage(usage, turn.usage);
      const assistant = { role: 'assistant', content: turn.content, ...(turn.native ? { native: turn.native } : {}) };
      messages.push(assistant);
      await log({ type: 'turn', stopReason: turn.stopReason, model: turn.model ?? null, detail: turn.detail ?? null, usage: turn.usage });
      await log({ type: 'message', message: { role: 'assistant', content: turn.content } });

      const calls = turn.content.filter((b) => b.type === 'tool_call');
      if (turn.stopReason === 'pause') continue;
      if (turn.stopReason === 'refusal') {
        Object.assign(result, { reason: 'refusal', reply: REPLIES.refusal });
        break;
      }
      if (turn.stopReason === 'max_tokens') {
        // Never run tool calls from a cut-off turn: their input may be truncated.
        Object.assign(result, { reason: 'max_tokens', reply: REPLIES.max_tokens });
        break;
      }
      if (turn.stopReason !== 'tool_use' || !calls.length) {
        // A finished answer counts even if this last turn crossed the token threshold.
        Object.assign(result, { status: 'succeeded', reason: null, reply: textOf(turn.content) || '(no reply)' });
        break;
      }
      if (overTokens()) {
        stopForBudget(); // don't start tools whose results could never be sent back
        break;
      }

      // All results of one turn go back in a single user message.
      const results = [];
      for (const call of calls) {
        if (Date.now() >= deadline) {
          stopForBudget();
          break loop;
        }
        const { content, isError } = await runTool(scope, call.name, call.input, { deadline });
        results.push({ type: 'tool_result', id: call.id, content, ...(isError ? { isError: true } : {}) });
      }
      const toolMessage = { role: 'user', content: results };
      messages.push(toolMessage);
      await log({ type: 'message', message: toolMessage });
    }
  } catch (err) {
    Object.assign(result, { status: 'failed', reason: 'error', reply: REPLIES.error, error: String(err?.message ?? err) });
  } finally {
    try {
      await writeLog('result.json', { ...result, startedAt, finishedAt: now(), limits });
    } finally {
      await transcript.close();
      await logDir.close();
      await scope.close();
    }
  }
  return result;
}

const TIMED_OUT = Symbol('timed out');
// Runs fn(signal) until the deadline. On timeout the signal is aborted (so the provider can cancel
// its request instead of spending tokens in the background) and TIMED_OUT is returned.
function withDeadline(fn, deadline) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      resolve(TIMED_OUT); // settle the race first: aborting makes `work` reject synchronously
      controller.abort();
    }, Math.max(0, deadline - Date.now()));
  });
  const work = fn(controller.signal);
  work.catch(() => {}); // after a timeout the aborted request's rejection is expected
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

function addUsage(total, u = {}) {
  total.inputTokens += u.inputTokens ?? 0;
  total.outputTokens += u.outputTokens ?? 0;
  total.cacheReadTokens += u.cacheReadTokens ?? 0;
  total.cacheWriteTokens += u.cacheWriteTokens ?? 0;
}

function textOf(content) {
  return content
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
    .trim();
}

function newRunId(date) {
  const stamp = date.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return `${stamp}-${randomBytes(3).toString('hex')}`;
}
