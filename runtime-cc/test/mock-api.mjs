// A local stand-in for the Messages API, for driving the real Claude Code binary in tests without a login
// or a real model: point it here with ANTHROPIC_BASE_URL and a dummy ANTHROPIC_API_KEY.
//   startMockApi(script) -> { url, requests, auth, toolResults, close }
// `script` is a list of turns; each is either { tool: name, input } (a tool call) or { text } (the end).
// tokens: how long the request is said to have been, for what Claude Code does about a long one.
// The turn played is the number of assistant messages already in the request. Requests without tools
// (side requests such as titles) get a short text reply. Every tool_result the binary sends back is
// recorded in toolResults as { tool_use_id, is_error, text }.
import http from 'node:http';

export function startMockApi(script) {
  const requests = [];
  const auth = []; // the authorization header of each request
  const toolResults = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const url = req.url.split('?')[0];
      if (req.method !== 'POST' || !url.endsWith('/v1/messages')) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'mock' } }));
        return;
      }
      const r = JSON.parse(body || '{}');
      auth.push(req.headers.authorization);
      requests.push({ url, tools: (r.tools ?? []).length, messages: (r.messages ?? []).length, body: r });
      for (const m of r.messages ?? []) {
        if (!Array.isArray(m.content)) continue;
        for (const b of m.content) {
          if (b.type !== 'tool_result') continue;
          const text = typeof b.content === 'string' ? b.content : (b.content ?? []).map((c) => c.text ?? '').join('');
          if (!toolResults.some((t) => t.tool_use_id === b.tool_use_id)) toolResults.push({ tool_use_id: b.tool_use_id, is_error: b.is_error === true, text });
        }
      }
      const turn = (r.messages ?? []).filter((m) => m.role === 'assistant').length;
      const step = !r.tools?.length ? { text: 'ok' } : (script[turn] ?? { text: 'done' });
      const block = step.tool
        ? { type: 'tool_use', id: `toolu_mock_${turn}`, name: step.tool, input: step.input }
        : { type: 'text', text: step.text };
      const stop = step.tool ? 'tool_use' : 'end_turn';
      const usage = { input_tokens: step.tokens ?? 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
      const message = { id: `msg_mock_${requests.length}`, type: 'message', role: 'assistant', model: r.model ?? 'mock', content: [block], stop_reason: stop, stop_sequence: null, usage };
      if (!r.stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(message));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      send('message_start', { message: { ...message, content: [], stop_reason: null, usage: { ...usage, output_tokens: 1 } } });
      if (step.tool) {
        send('content_block_start', { index: 0, content_block: { ...block, input: {} } });
        send('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(step.input) } });
      } else {
        send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
        send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: step.text } });
      }
      send('content_block_stop', { index: 0 });
      send('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } });
      send('message_stop', {});
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ url: `http://127.0.0.1:${server.address().port}`, requests, auth, toolResults, close: () => new Promise((r) => server.close(r)) });
    });
  });
}
