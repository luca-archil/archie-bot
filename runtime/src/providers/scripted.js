// A provider that plays back scripted turns: for tests and local dry runs without a model.
// Each script entry is a function (input) => ProviderTurn-ish, or a plain turn object.
// Missing fields get defaults: stopReason is 'tool_use' when the turn has tool calls, else 'end'.

/**
 * @param {Array<object | ((input: { system: string, messages: object[], tools: object[] }) => object)>} script
 * @returns {import('@archie/core').Provider & { calls: object[] }}
 */
export function createScriptedProvider(script) {
  const queue = [...script];
  const calls = [];
  return {
    name: 'scripted',
    calls,
    async step(input) {
      // Snapshot what the model would have seen on this call.
      calls.push({ system: input.system, messages: structuredClone(input.messages), tools: input.tools });
      if (!queue.length) throw new Error('scripted provider: no turns left');
      const next = queue.shift();
      const turn = typeof next === 'function' ? await next(input) : next;
      const content = turn.content ?? [];
      return {
        content,
        stopReason: turn.stopReason ?? (content.some((b) => b.type === 'tool_call') ? 'tool_use' : 'end'),
        usage: turn.usage ?? { inputTokens: 100, outputTokens: 10 },
        model: 'scripted',
        ...(turn.detail ? { detail: turn.detail } : {}),
      };
    },
  };
}

/** Helpers to write scripts tersely. */
export const say = (text) => ({ content: [{ type: 'text', text }] });
let nextId = 0;
export const call = (name, input) => ({ type: 'tool_call', id: `call_${++nextId}`, name, input });
export const calls = (...blocks) => ({ content: blocks });
