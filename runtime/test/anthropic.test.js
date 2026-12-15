// The Anthropic provider against a fake client: request shape and response mapping. No network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAnthropicProvider, TOOL_DEFS } from '@archie/runtime';
import { buildRequest, parseResponse, parseUsage, DEFAULTS } from '../src/providers/anthropic.js';

const apiResponse = (over = {}) => ({
  model: 'claude-opus-5-5',
  stop_reason: 'tool_use',
  stop_details: null,
  content: [
    { type: 'thinking', thinking: '', signature: 'sig-1' },
    { type: 'text', text: 'Let me check.' },
    { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: '/mnt/archil/bot/AGENTS.md' } },
  ],
  usage: { input_tokens: 50, output_tokens: 30, cache_read_input_tokens: 900, cache_creation_input_tokens: 100 },
  ...over,
});

test('defaults: claude-opus-5-5 at medium effort', () => {
  assert.deepEqual({ ...DEFAULTS }, { model: 'claude-opus-5-5', effort: 'medium', maxTokens: 16000 });
});

test('buildRequest: model, effort, caching, fallback, tools, and message mapping', () => {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    // An earlier turn from this provider: replayed verbatim, thinking block included.
    { role: 'assistant', content: [{ type: 'tool_call', id: 'toolu_1', name: 'list_dir', input: {} }], native: { provider: 'anthropic', content: apiResponse().content } },
    { role: 'user', content: [{ type: 'tool_result', id: 'toolu_1', content: 'boom', isError: true }, { type: 'tool_result', id: 'toolu_2', content: 'ok' }] },
    // A turn from another provider: converted from neutral blocks.
    { role: 'assistant', content: [{ type: 'text', text: 'x' }, { type: 'tool_call', id: 't3', name: 'search', input: { text: 'a', path: '/' } }], native: { provider: 'other', content: [] } },
  ];
  const req = buildRequest({ system: 'SYS', messages, tools: TOOL_DEFS, model: 'claude-opus-5-5', effort: 'medium', maxTokens: 16000, fallbacks: true });
  assert.equal(req.model, 'claude-opus-5-5');
  assert.equal(req.max_tokens, 16000);
  assert.deepEqual(req.output_config, { effort: 'medium' });
  assert.deepEqual(req.cache_control, { type: 'ephemeral' });
  assert.deepEqual(req.betas, ['server-side-fallback-2026-07-01']);
  assert.equal(req.fallbacks, 'default');
  assert.equal(req.thinking, undefined, 'Opus 5.5 rejects disabled thinking; leave it unset (adaptive)');
  assert.equal(req.system, 'SYS');
  assert.deepEqual(req.tools.map((t) => Object.keys(t).sort()), TOOL_DEFS.map(() => ['description', 'input_schema', 'name']));
  assert.deepEqual(req.tools[0].input_schema, TOOL_DEFS[0].inputSchema);
  assert.deepEqual(req.messages[0], { role: 'user', content: [{ type: 'text', text: 'hi' }] });
  assert.deepEqual(req.messages[1].content, apiResponse().content);
  assert.deepEqual(req.messages[2].content, [
    { type: 'tool_result', tool_use_id: 'toolu_1', content: 'boom', is_error: true },
    { type: 'tool_result', tool_use_id: 'toolu_2', content: 'ok' },
  ]);
  assert.deepEqual(req.messages[3].content, [
    { type: 'text', text: 'x' },
    { type: 'tool_use', id: 't3', name: 'search', input: { text: 'a', path: '/' } },
  ]);
  const noFallback = buildRequest({ system: '', messages: [], tools: [], model: 'm', effort: 'low', maxTokens: 1, fallbacks: false });
  assert.equal(noFallback.betas, undefined);
  assert.equal(noFallback.fallbacks, undefined);
});

test('parseResponse: neutral blocks, native content kept, usage includes cache tokens', () => {
  const turn = parseResponse(apiResponse());
  assert.deepEqual(turn.content, [
    { type: 'text', text: 'Let me check.' },
    { type: 'tool_call', id: 'toolu_1', name: 'read_file', input: { path: '/mnt/archil/bot/AGENTS.md' } },
  ]);
  assert.deepEqual(turn.native, { provider: 'anthropic', content: apiResponse().content });
  assert.equal(turn.stopReason, 'tool_use');
  assert.deepEqual(turn.usage, { inputTokens: 1050, outputTokens: 30, cacheReadTokens: 900, cacheWriteTokens: 100 });
  assert.equal(turn.detail, null);
});

test('parseResponse: stop reasons, refusal category, unknown blocks ignored', () => {
  const stop = (s) => parseResponse(apiResponse({ stop_reason: s })).stopReason;
  assert.deepEqual(['end_turn', 'stop_sequence', 'tool_use', 'max_tokens', 'model_context_window_exceeded', 'refusal', 'pause_turn', 'something_new'].map(stop),
    ['end', 'end', 'tool_use', 'max_tokens', 'max_tokens', 'refusal', 'pause', 'end']);
  const refused = parseResponse(apiResponse({ stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber' }, content: [] }));
  assert.equal(refused.detail, 'cyber');
  const fallback = parseResponse(apiResponse({
    stop_reason: 'end_turn',
    model: 'claude-opus-4-8',
    content: [{ type: 'fallback', from: { model: 'claude-opus-5-5' }, to: { model: 'claude-opus-4-8' } }, { type: 'text', text: 'hi' }],
  }));
  assert.deepEqual(fallback.content, [{ type: 'text', text: 'hi' }]);
  assert.equal(fallback.model, 'claude-opus-4-8');
});

test('step() calls beta.messages.create with the request and passes the abort signal', async () => {
  const seen = [];
  const client = { beta: { messages: { create: async (body, options) => { seen.push({ body, options }); return apiResponse({ stop_reason: 'end_turn' }); } } } };
  const provider = createAnthropicProvider({ client, effort: 'high' });
  const signal = new AbortController().signal;
  const turn = await provider.step({ system: 'S', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], tools: TOOL_DEFS, signal });
  assert.equal(turn.stopReason, 'end');
  assert.equal(seen[0].body.output_config.effort, 'high');
  assert.equal(seen[0].options.signal, signal);
});

test('usage after a server-side fallback counts every attempt (usage.iterations), not just the served one', () => {
  const response = apiResponse({
    stop_reason: 'end_turn',
    model: 'claude-opus-4-8',
    usage: {
      // top level: only the attempt that produced the message
      input_tokens: 40, output_tokens: 300, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
      iterations: [
        { type: 'message', input_tokens: 1000, output_tokens: 120, cache_read_input_tokens: 5000, cache_creation_input_tokens: 0 },
        { type: 'fallback_message', input_tokens: 40, output_tokens: 300, cache_read_input_tokens: 0, cache_creation_input_tokens: 6000 },
      ],
    },
  });
  assert.deepEqual(parseResponse(response).usage, { inputTokens: 12040, outputTokens: 420, cacheReadTokens: 5000, cacheWriteTokens: 6000 });
  // Without iterations the top-level counters are used.
  assert.deepEqual(parseUsage({ input_tokens: 5, output_tokens: 1 }), { inputTokens: 5, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 });
  assert.deepEqual(parseUsage({ input_tokens: 5, output_tokens: 1, iterations: [] }), { inputTokens: 5, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 });
  assert.deepEqual(parseUsage(undefined), { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
});
