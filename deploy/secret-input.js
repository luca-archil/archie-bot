// How Luca's live secrets reach the secrets command (archil-cli.js) without landing in a log, the chat, shell history
// or a file: hidden prompts in a real terminal, or a one-time form on a local port, for where there is no terminal (a
// Spindle ! command has none; the form opens under Previews). Values live only in this process's memory. Nothing here
// prints, logs or returns a value in a message: only names.
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';

const clean = (value) => (typeof value === 'string' ? value.trim() : value);

/** Reads one line from a terminal with echo off. Refuses when there is no terminal, so it never falls back to echoing. */
export function askHidden(label, { input = process.stdin, output = process.stderr } = {}) {
  if (!input.isTTY || typeof input.setRawMode !== 'function') return Promise.reject(new Error('The secrets prompts need a terminal'));
  return new Promise((resolve, reject) => {
    let value = '';
    const finish = (settle) => {
      input.removeListener('data', onData);
      input.setRawMode(false);
      input.pause();
      output.write('\n');
      settle();
    };
    function onData(chunk) {
      for (const ch of chunk.toString('utf8')) {
        if (ch === '\r' || ch === '\n') return finish(() => resolve(clean(value)));
        if (ch === '\u0003' || ch === '\u0004') return finish(() => reject(new Error('Cancelled')));
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else if (ch >= ' ') value += ch;
      }
      return undefined;
    }
    output.write(`${label} (hidden): `);
    input.setRawMode(true);
    input.resume();
    input.on('data', onData);
  });
}

/** Asks for each name at a hidden prompt; a malformed one is asked again, up to three times. */
export async function secretsFromTerminal(names, check, { ask = askHidden, output = process.stderr } = {}) {
  const secrets = {};
  for (const name of names) secrets[name] = await ask(name);
  for (let tries = 0; ; tries += 1) {
    const problem = check(secrets);
    if (problem === null) return secrets;
    if (!names.includes(problem) || tries === 2) throw new Error(`Secrets refused: ${problem}`);
    output.write(`${problem} is missing or not in the expected form. Paste it again.\n`);
    secrets[problem] = await ask(problem);
  }
}

const escape = (text) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const HEADERS = {
  'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
};
function page(names, note = '') {
  const fields = names.map((name) => `<label>${escape(name)}<input type="password" name="${escape(name)}" autocomplete="off" spellcheck="false" required></label>`).join('\n');
  return `<!doctype html><html><head><meta charset="utf-8"><title>archie secrets</title>
<style>body{font:16px system-ui;max-width:34em;margin:2em auto;padding:0 1em}label{display:block;margin:1em 0}input{display:block;width:100%;padding:.4em;font:inherit}p.note{color:#a00}</style></head>
<body><h1>archie: set the live secrets</h1>
<p>Paste each value. Nothing is shown or saved; the form works once, then closes.</p>
${note ? `<p class="note">${escape(note)}</p>` : ''}
<form method="post" action="/" autocomplete="off">
<label>Code (from the private request under Needs you)<input type="password" name="code" autocomplete="off" required></label>
${fields}
<button type="submit">Send to archie</button></form></body></html>`;
}

/**
 * Serves a one-time form on a local port and resolves with the secrets from the first well-formed submission that
 * carries the form's code: fresh random characters made here, written only to the runner's terminal, which the runner
 * gives Luca privately (a spindle need), never in a channel post. Three wrong codes close the form for good. A
 * malformed value: the page names the field (never a value) and can be sent again. The server closes on success, on
 * timeout and after the third wrong code.
 */
export const newFormCode = () => randomBytes(9).toString('base64url');

export function secretsFromForm(names, check, { port, code = newFormCode(), host = '0.0.0.0', timeoutMs = 15 * 60_000, maxWrongCodes = 3, log = (line) => process.stderr.write(`${line}\n`) }) {
  if (typeof code !== 'string' || code.length < 10) return Promise.reject(new Error('The form code needs at least 10 characters'));
  return new Promise((resolve, reject) => {
    let done = false;
    let wrongCodes = 0;
    const server = createServer((request, response) => {
      const send = (status, body) => { response.writeHead(status, HEADERS); response.end(body); };
      if (done) return send(410, '<!doctype html><p>This form has been used and is closed.</p>');
      if (request.method === 'GET' && (request.url === '/' || request.url?.startsWith('/?'))) return send(200, page(names));
      if (request.method !== 'POST' || request.url !== '/') return send(404, '<!doctype html><p>Not here.</p>');
      const chunks = [];
      let size = 0;
      // Over 16 KB the request is dropped mid-upload, so the client may see a reset rather than this 413.
      request.on('data', (chunk) => {
        size += chunk.length;
        if (size > 16_384) { request.destroy(); return; }
        chunks.push(chunk);
      });
      request.on('end', () => {
        if (done || size > 16_384) return send(413, '<!doctype html><p>Too large.</p>');
        const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
        if (clean(form.get('code') ?? '') !== code) {
          wrongCodes += 1;
          if (wrongCodes >= maxWrongCodes) {
            done = true;
            log(`Form: ${wrongCodes} wrong codes; the form is closed and nothing was sent.`);
            send(403, '<!doctype html><p>Too many wrong codes. The form is closed and nothing was sent.</p>');
            clearTimeout(timer);
            server.close();
            reject(new Error('The secrets form closed after too many wrong codes'));
            return undefined;
          }
          log(`Form: a submission with a wrong code was refused (${wrongCodes} of ${maxWrongCodes}).`);
          return send(403, page(names, 'The code does not match. Nothing was sent.'));
        }
        const secrets = Object.fromEntries(names.map((name) => [name, clean(form.get(name) ?? '')]));
        const problem = check(secrets);
        if (problem !== null) {
          log(`Form: ${problem} was missing or not in the expected form; nothing was sent.`);
          return send(400, page(names, `${problem} is missing or not in the expected form. Nothing was sent.`));
        }
        done = true;
        send(200, '<!doctype html><p>Received. archie is being updated now; the result shows in the terminal that started this form. You can close this page.</p>');
        clearTimeout(timer);
        server.close();
        resolve(secrets);
        return undefined;
      });
      return undefined;
    });
    const timer = setTimeout(() => { done = true; server.close(); reject(new Error('The secrets form timed out')); }, timeoutMs);
    server.once('error', (error) => { clearTimeout(timer); reject(error); });
    server.listen(port, host, () => {
      log(`Secrets form open on port ${server.address().port} for ${Math.round(timeoutMs / 60_000)} minutes. Open it under Previews.`);
      log(`Form code (give it to Luca in a spindle need only, never in a channel post): ${code}`);
    });
  });
}
