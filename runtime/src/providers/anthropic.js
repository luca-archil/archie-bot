// Anthropic provider: one Messages API call per turn, translated to and from the neutral shapes
// in @archie/core. The API key is never read here: the SDK's default credential lookup is used,
// and in deployed sandboxes the key is injected at egress.
import Anthropic from '@anthropic-ai/sdk';

export const DEFAULTS = Object.freeze({
  model: 'claude-opus-5-5',
  effort: 'medium',
  maxTokens: 16_000, // per turn; non-streaming requests stay well under SDK timeouts
});

// Server-side refusal fallback: on a policy decline the API retries on Anthropic's recommended
// model for that category, inside the same call.
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

const STOP_REASONS = {
  end_turn: 'end',
  stop_sequence: 'end',
  tool_use: 'tool_use',
  max_tokens: 'max_tokens',
  refusal: 'refusal',
  pause_turn: 'pause',
};

/**
 * @param {object} [opts]
 * @param {object} [opts.client]      an Anthropic client (tests pass a fake)
 * @param {string} [opts.model]
 * @param {'low'|'medium'|'high'|'xhigh'|'max'} [opts.effort]
 * @param {number} [opts.maxTokens]
 * @param {boolean} [opts.fallbacks]  server-side refusal fallback (default on)
 * @returns {import('@archie/core').Provider}
 */
export function createAnthropicProvider({ client, model = DEFAULTS.model, effort = DEFAULTS.effort, maxTokens = DEFAULTS.maxTokens, fallbacks = true } = {}) {
  let api = client;
  return {
    name: 'anthropic',
    model,
    async step({ system, messages, tools, signal }) {
      api ??= new Anthropic();
      const request = buildRequest({ system, messages, tools, model, effort, maxTokens, fallbacks });
      const response = await api.beta.messages.create(request, signal ? { signal } : undefined);
      return parseResponse(response);
    },
  };
}

/** Neutral request → Messages API request body. Exported for tests. */
export function buildRequest({ system, messages, tools, model, effort, maxTokens, fallbacks }) {
  return {
    model,
    max_tokens: maxTokens,
    output_config: { effort },
    // Caches the longest stable prefix (tools → system → earlier turns) on every call.
    cache_control: { type: 'ephemeral' },
    ...(fallbacks ? { betas: [FALLBACK_BETA], fallbacks: 'default' } : {}),
    system,
    tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema })),
    messages: messages.map(toApiMessage),
  };
}

function toApiMessage(m) {
  if (m.role === 'assistant') {
    // Our own earlier turns go back exactly as received (thinking blocks included).
    if (m.native?.provider === 'anthropic') return { role: 'assistant', content: m.native.content };
    return {
      role: 'assistant',
      content: m.content.map((b) => {
        if (b.type === 'text') return { type: 'text', text: b.text };
        if (b.type === 'tool_call') return { type: 'tool_use', id: b.id, name: b.name, input: b.input };
        throw new Error(`assistant block "${b.type}" can't be sent to Anthropic`);
      }),
    };
  }
  return {
    role: 'user',
    content: m.content.map((b) => {
      if (b.type === 'text') return { type: 'text', text: b.text };
      if (b.type === 'tool_result') {
        return { type: 'tool_result', tool_use_id: b.id, content: b.content, ...(b.isError ? { is_error: true } : {}) };
      }
      throw new Error(`user block "${b.type}" can't be sent to Anthropic`);
    }),
  };
}

/** Messages API response → neutral ProviderTurn. Exported for tests. */
export function parseResponse(response) {
  const content = [];
  for (const block of response.content ?? []) {
    if (block.type === 'text') content.push({ type: 'text', text: block.text });
    else if (block.type === 'tool_use') content.push({ type: 'tool_call', id: block.id, name: block.name, input: block.input });
    // thinking, fallback and any newer block types live only in `native`
  }
  const u = response.usage ?? {};
  const cacheRead = u.cache_read_input_tokens ?? 0;
  const cacheWrite = u.cache_creation_input_tokens ?? 0;
  return {
    content,
    native: { provider: 'anthropic', content: response.content },
    stopReason: STOP_REASONS[response.stop_reason] ?? 'end',
    usage: {
      inputTokens: (u.input_tokens ?? 0) + cacheRead + cacheWrite,
      outputTokens: u.output_tokens ?? 0,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
    },
    model: response.model,
    detail: response.stop_reason === 'refusal' ? (response.stop_details?.category ?? null) : null,
  };
}
