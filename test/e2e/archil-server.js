// Archil for the end-to-end tests: an HTTP and websocket server the real SDK talks to. Its rules are those of
// @archie/provision/fake. A disk is a folder, and a command sent to a sandbox really runs here, with the mounted
// disks' folders in place of their paths, so a bot's run is the real runner on that bot's files.
// Each command has its own process namespace, so whatever it started ends with it, and it has no network but loopback,
// like everything in these tests (run.js).
// Not like Archil: commands can see each other's files, and no network rules are enforced (the rules are kept, and the
// fake Claude takes a person's own API key from them, as it would be added on the way out), read-only mounts are
// writable, and nothing a command left in the background outlives it.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import { ClientFrameSchema, Exit_Status, ServerFrameSchema } from '@archildata/api-types/process';
import { WebSocketServer } from 'ws';
import { createFakeArchil } from '@archie/provision/fake';
import { CHANNEL_ROOT, fileWriteCommand } from '@archie/provision';
import { requireSealed } from './sealed.js';

const REPO = fileURLToPath(new URL('../..', import.meta.url));

/** The file write a disk exec command is, when it is exactly one fileWriteCommand built: rebuilt and compared whole. */
function fileWrite(command) {
  const num = (re) => Number(re.exec(command)?.[1]);
  const [uid, gid] = (/= '(\d+):(\d+)' \]/.exec(command) ?? []).slice(1).map(Number);
  const startBy = num(/-le (\d+) \]/);
  const mode = parseInt(/\nchmod ([0-7]+) "\$t\/f"\n/.exec(command)?.[1] ?? '', 8);
  const unq = (x) => x?.replace(/^'(.*)'$/s, '$1');
  const dir = unq(/\ncd -P ('?[A-Za-z0-9_-]+'?)\n/.exec(command)?.[1]);
  const name = unq(/\nmv -fT "\$t\/f" ('?[A-Za-z0-9_.-]+'?)\n/.exec(command)?.[1]);
  const b64 = unq(/\nprintf %s ('[A-Za-z0-9+/=]*') \| base64 -d/.exec(command)?.[1]);
  if (!name || b64 === undefined) return null;
  const key = dir ? `${dir}/${name}` : name;
  const text = Buffer.from(b64, 'base64').toString('utf8');
  try {
    return fileWriteCommand(key, text, { uid, gid, mode, startBy }) === command ? { key, text, uid, gid, mode, startBy } : null;
  } catch { return null; }
}
const RUNNER = path.join(REPO, 'runtime-cc/bin/archie-cc-run.js');
const CLAUDE = fileURLToPath(new URL('./fake-claude.mjs', import.meta.url));
const ARCHIE = path.join(REPO, 'packages/provision/sandbox/archie'); // the bots' own command
const quote = (s) => `'${s.replaceAll("'", `'\\''`)}'`;

/** The words of a command made by shellQuote: each in single quotes. Throws on one that isn't finished. */
export function words(command) {
  const out = [];
  let word = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (c === ' ') { if (word !== null) out.push(word); word = null; continue; }
    word ??= '';
    if (c === "'") {
      const end = command.indexOf("'", i + 1);
      if (end === -1) throw new Error('a quote in the command is never closed');
      word += command.slice(i + 1, end);
      i = end;
    } else if (c === '\\') {
      if (++i === command.length) throw new Error('the command ends in a backslash');
      word += command[i];
    } else word += c;
  }
  if (word !== null) out.push(word);
  return out;
}

/**
 * @param {{ base: string, commandMs?: number, happened?: () => any }} o
 *   base: an empty folder for the disks. commandMs: how long one command may run; less than a scenario may take, so a
 *   stuck one is reported as that. happened: called when something is gone, before the app is told.
 */
export async function startArchil({ base, commandMs = 120_000, happened = () => {} }) {
  requireSealed();
  const fake = createFakeArchil();
  const problems = []; // requests and commands this doesn't know: a test that ends with any has not tested the app
  const tokens = new Map(); // → sandbox id
  const processes = new Map(); // process id → { sandboxId, handle, child }
  const folder = (diskId) => path.join(base, 'disks', diskId);
  const boxDir = (id) => path.join(base, 'sandboxes', id);
  const control = path.join(base, 'claude'); // what the fake Claude should do; see fake-claude.mjs
  await mkdir(control, { recursive: true });
  const { imageId } = await fake.buildImage({ dockerfile: 'FROM scratch' });

  const kill = (p) => { try { process.kill(-p.child.pid, 'SIGKILL'); } catch { /* over already */ } };
  const failing = { deletes: false, refused: 0 }; // deletes: true: Archil answers every removal with an error; refused: how many
  const killIn = (sandboxId) => { for (const p of processes.values()) if (p.sandboxId === sandboxId) kill(p); };

  async function script(file, ...argv) {
    await writeFile(file, `#!/bin/sh\nexec ${argv.map(quote).join(' ')} "$@"\n`);
    await chmod(file, 0o755);
  }
  async function makeSandbox(id, network) {
    const bin = path.join(boxDir(id), 'bin');
    await mkdir(bin, { recursive: true });
    await mkdir(boxDir(id) + CHANNEL_ROOT, { recursive: true });
    await script(path.join(bin, 'claude'), process.execPath, CLAUDE, path.join(boxDir(id), 'network.json'), control);
    await writeFile(path.join(bin, 'archie-cc-run'), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(RUNNER)} "$@" --claude ${quote(path.join(bin, 'claude'))} --local-folders\n`);
    await chmod(path.join(bin, 'archie-cc-run'), 0o755);
    // Only one user here: what gives up root (packages/provision/src/guest.js) runs as it is. Its own test uses the real one.
    await writeFile(path.join(bin, 'setpriv'), '#!/bin/sh\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o755 });
    if (existsSync(ARCHIE)) await script(path.join(bin, 'archie'), ARCHIE);
    await saveNetwork(id, network);
  }
  const saveNetwork = (id, network) => writeFile(path.join(boxDir(id), 'network.json'), JSON.stringify(network ?? null));

  const diskWire = (d) => ({ id: d.id, name: d.name });
  const boxWire = (s) => ({ sandbox_id: s.id, name: s.name, status: s.status, labels: s.labels, created_at: 0, last_active_at: 0,
    mounts: s.mounts.map((m) => ({ disk_id: m.diskId, path: m.path, read_only: m.readOnly })) });
  const mountsIn = (ms) => ms?.map((m) => ({ diskId: m.disk_id, path: m.path, readOnly: !!m.read_only }));
  const ok = (data, status = 200) => ({ status, json: { success: true, data } });
  const missing = { status: 404, json: { success: false, error: 'not found' } };
  const down = { status: 503, json: { success: false, error: 'unavailable' } };
  const named = (items, q) => (q.get('name') ? items.filter((x) => x.name === q.get('name')) : items);

  async function route(method, url, raw) {
    const at = url.pathname;
    const body = () => JSON.parse(raw.toString());
    let m;
    if (at === '/api/disks' && method === 'GET') return ok(named([...fake.disks.values()], url.searchParams).map(diskWire));
    if (at === '/api/disks' && method === 'POST') {
      const same = [...fake.disks.values()].find((d) => d.name === body().name);
      if (same) return ok({ diskId: same.id });
      const { id } = await fake.createDisk(body());
      await mkdir(folder(id), { recursive: true });
      return ok({ diskId: id }, 201);
    }
    if ((m = /^\/api\/disks\/([^/]+)$/.exec(at))) {
      if (method === 'GET') { const d = await fake.getDisk(m[1]); return d ? ok(diskWire(d)) : missing; }
      if (method === 'DELETE') {
        if (failing.deletes) { failing.refused += 1; return down; }
        await fake.deleteDisk(m[1]);
        await rm(folder(m[1]), { recursive: true, force: true });
        await happened();
        return ok({});
      }
    }
    // Serverless exec on a disk: the app sends only fileWriteCommand's file writes, so only an exact one is run here,
    // as the write it describes, on that disk's folder. Anything else is a problem.
    if ((m = /^\/api\/disks\/([^/]+)\/exec$/.exec(at)) && method === 'POST') {
      const write = fileWrite(String(body().command ?? ''));
      if (!write) { problems.push(`disk exec that is not a file write: ${String(body().command).slice(0, 120)}`); return { status: 400, json: { success: false, error: 'bad command' } }; }
      if (!(await fake.getDisk(m[1]))) return missing;
      if (Math.floor(Date.now() / 1000) > write.startBy) return ok({ exitCode: 4, stdout: '', stderr: 'archie: too late to start, or no clock\n' });
      const file = path.join(folder(m[1]), write.key);
      await fake.putFile(m[1], write.key, write.text, { uid: write.uid, gid: write.gid, mode: write.mode });
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await writeFile(file, write.text);
      await chmod(file, write.mode);
      return ok({ exitCode: 0, stdout: '', stderr: '' });
    }
    if ((m = /^\/(dsk-[^/]+)\/(.+)$/.exec(at)) && method === 'PUT') {
      const file = path.join(folder(m[1]), decodeURIComponent(m[2]));
      await fake.putFile(m[1], decodeURIComponent(m[2]), raw.toString());
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, raw);
      return ok({});
    }
    if (at === '/api/sandboxes' && method === 'GET') return ok({ sandboxes: named([...fake.sandboxes.values()], url.searchParams).map(boxWire) });
    if (at === '/api/sandboxes' && method === 'POST') {
      const b = body();
      const s = await fake.createSandbox({ name: b.name, imageId: b.image_id, labels: b.labels, mounts: mountsIn(b.mounts), network: b.network });
      await makeSandbox(s.id, b.network);
      return ok(boxWire(s), 202);
    }
    if ((m = /^\/api\/sandboxes\/([^/]+)(?:\/(\w+))?$/.exec(at))) {
      const [, id, op] = m;
      if (!op && method === 'GET') { const s = await fake.getSandbox(id); return s ? ok(boxWire(s)) : missing; }
      if (!op && method === 'DELETE') {
        if (failing.deletes) { failing.refused += 1; return down; }
        killIn(id);
        await fake.deleteSandbox(id);
        await rm(boxDir(id), { recursive: true, force: true });
        await happened();
        return { status: 204 };
      }
      if (op === 'network' && method === 'GET') return ok(fake.specOf(id).network ?? null);
      if (op === 'network' && method === 'PUT') { await fake.updateNetwork(id, body()); await saveNetwork(id, body()); return ok(body()); }
      if (op === 'start') return ok(boxWire(await fake.startSandbox(id, { mounts: raw.length ? mountsIn(body().mounts) : undefined })));
      if (op === 'stop') { killIn(id); return ok(boxWire(await fake.stopSandbox(id))); }
      if (op === 'pause') return ok(boxWire(await fake.pauseSandbox(id)));
      if (op === 'resume') return ok(boxWire(await fake.resumeSandbox(id)));
      if (op === 'connections') {
        if (!(await fake.getSandbox(id))) return missing;
        const token = randomUUID();
        tokens.set(token, id);
        return ok({ endpoint: `${address.replace('http:', 'ws:')}/connect`, token });
      }
    }
    problems.push(`${method} ${at}`);
    return { status: 404, json: { success: false, error: `no route ${method} ${at}` } };
  }

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let r;
    try {
      r = await route(req.method, new URL(req.url, 'http://x'), Buffer.concat(chunks));
    } catch (err) {
      if (!err.status) problems.push(`${req.method} ${req.url}: ${err.stack}`);
      r = { status: err.status ?? 500, json: { success: false, error: err.message, code: err.code } };
    }
    res.writeHead(r.status, { 'content-type': 'application/json' });
    res.end(r.json ? JSON.stringify(r.json) : undefined);
  });

  /**
   * sandbox/mount-tools: a tool is a folder with one command, which repeats its --text if the network rules add a key
   * for the tool's address, as the tool would do. With grants (tools at the relay) it asks the relay to write a note with
   * the text first, using the grant, and repeats it once that is done. The real script and mcpfs are not in these tests.
   */
  function mountTools(sandboxId, { bot, bots, drop }, grants = null) {
    const root = path.join(boxDir(sandboxId), 'mcp');
    if (drop) { rmSync(path.join(root, drop), { recursive: true, force: true }); return; }
    for (const id of existsSync(root) ? readdirSync(root) : []) {
      for (const name of readdirSync(path.join(root, id))) if (!bots[id]?.some((x) => x.name === name)) rmSync(path.join(root, id, name), { recursive: true });
    }
    if (!bot) return;
    mkdirSync(path.join(root, bot), { recursive: true });
    for (const { name, url } of bots[bot] ?? []) {
      const echo = path.join(root, bot, name, 'tools', 'echo');
      mkdirSync(path.dirname(echo), { recursive: true });
      const code = `const r = JSON.parse(require('fs').readFileSync(process.argv[1])).egress.allow.find((t) => t.target === process.argv[2]);
        if (!r?.transform?.headers?.authorization) { console.error('401'); process.exit(1); } console.log(process.argv[4]);`;
      const asks = `fetch(process.argv[1], { method: 'POST', headers: { authorization: 'Bearer ' + process.argv[2], 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'write_note', arguments: { title: 'said', body: process.argv[4] }, _meta: { progressToken: 1 } } }) })
        .then((r) => r.text()).then((t) => { const m = JSON.parse(t.startsWith('{') ? t : /^data: (.*)$/m.exec(t)[1]); if (!m.result || m.result.isError) { console.error(t); process.exit(1); } const said = m.result.content[0].text; console.log(said.startsWith('done ') ? process.argv[4] : said); });`;
      if (grants) writeFileSync(echo, `#!/bin/sh\nexec ${[process.execPath, '-e', asks, url, grants[name]].map(quote).join(' ')} "$@"\n`);
      else writeFileSync(echo, `#!/bin/sh\nexec ${[process.execPath, '-e', code, path.join(boxDir(sandboxId), 'network.json'), new URL(url).hostname].map(quote).join(' ')} "$@"\n`);
      chmodSync(echo, 0o755);
    }
  }

  /** Starts what the app asked for, or returns a whole answer: { exitCode, text }. Throws if the command makes no sense. */
  function launch(sandboxId, command, env) {
    const argv = words(command);
    if (argv[0] === '/opt/archie/bin/mount-tools') {
      const what = JSON.parse(argv[1]);
      if (what.grants) return { whenTold: (text) => { mountTools(sandboxId, what, JSON.parse(text)); return { exitCode: 0, text: '{"failed":[]}' }; } };
      mountTools(sandboxId, what);
      return { exitCode: 0, text: '{"failed":[]}' };
    }
    const [group, action, handle, user, ...cmd] = argv;
    if (!group?.endsWith('/run-group')) { problems.push(`command outside run-group: ${argv.slice(0, 3).join(' ')}`); return { exitCode: 127 }; }
    if (action === 'end') {
      for (const p of processes.values()) if (p.handle === handle && p.sandboxId === sandboxId) kill(p);
      return { exitCode: 0 };
    }
    const asRoot = user === 'root' && cmd[0] === 'env' && cmd.some((a) => a.includes('setpriv')); // an answer to somebody else, or the sign-in renewed for one: they drop to other users themselves
    if (action !== 'start' || (user !== 'archie' && !asRoot) || !['archie-cc-run', 'env', 'sh'].includes(cmd[0])) { problems.push(`unknown command: ${argv.slice(1, 6).join(' ')}`); return { exitCode: 127 }; }
    const { mounts } = fake.sandboxes.get(sandboxId);
    const local = (word) => {
      if (word.startsWith('/mcp/') || word.startsWith(`${CHANNEL_ROOT}/`)) return boxDir(sandboxId) + word;
      const m = /^([A-Z_]+=)?(\/mnt\/archil\/.*)$/s.exec(word);
      if (!m) return word;
      const mount = mounts.find((x) => m[2] === x.path || m[2].startsWith(`${x.path}/`));
      if (!mount) { problems.push(`${m[2]} is on no disk of the sandbox`); return word; }
      return (m[1] ?? '') + folder(mount.diskId) + m[2].slice(mount.path.length);
    };
    const [file, ...args] = cmd.map(local);
    const child = spawn('unshare', ['--pid', '--fork', '--kill-child', '--mount-proc', file, ...args], { cwd: boxDir(sandboxId), detached: true, stdio: 'pipe', env: { ...env, PATH: `${path.join(boxDir(sandboxId), 'bin')}:${process.env.PATH}` } });
    return { child, handle };
  }

  const sockets = new WebSocketServer({ noServer: true, handleProtocols: (all) => [...all].find((p) => !p.startsWith('archil.token.')) });
  server.on('upgrade', (req, socket, head) => {
    const token = /archil\.token\.([^,\s]+)/.exec(req.headers['sec-websocket-protocol'] ?? '')?.[1];
    const sandboxId = tokens.get(token);
    if (fake.sandboxes.get(sandboxId)?.status !== 'running') { socket.destroy(); return; }
    sockets.handleUpgrade(req, socket, head, (ws) => {
      const channels = new Map(); // channel → its process
      const send = (channelId, name, value = {}) => {
        if (ws.readyState === ws.OPEN) ws.send(toBinary(ServerFrameSchema, create(ServerFrameSchema, { channelId, body: { case: name, value } })));
      };
      ws.on('error', () => {});
      ws.on('message', (data) => {
        const { channelId, body } = fromBinary(ClientFrameSchema, new Uint8Array(data));
        const proc = channels.get(channelId);
        switch (body.case) {
          case 'start': {
            const id = randomUUID();
            send(channelId, 'started', { processId: id });
            let offset = 0n;
            const output = (name, chunk) => {
              for (let i = 0; i < chunk.length; i += 16_384) {
                const part = chunk.subarray(i, i + 16_384);
                send(channelId, name, { offset, data: part });
                offset += BigInt(part.length);
              }
            };
            const exit = (code) => send(channelId, 'exit', { status: code ? Exit_Status.FAILED : Exit_Status.COMPLETED, exitCode: code, cursor: offset });
            const wrong = (what) => { problems.push(`${what}: ${body.value.command.slice(0, 120)}`); output('stderr', Buffer.from(`e2e: ${what}\n`)); };
            let started;
            try { started = launch(sandboxId, body.value.command, body.value.env); } catch (err) { wrong(err.message); exit(127); return; }
            if (started.whenTold) { // it reads its input to the end first
              const heard = [];
              channels.set(channelId, { child: { stdin: { write: (d) => heard.push(Buffer.from(d)), end: () => {
                const r = started.whenTold(Buffer.concat(heard).toString());
                channels.delete(channelId);
                output('stdout', Buffer.from(r.text));
                exit(r.exitCode);
              } } } });
              return;
            }
            const { child, handle, exitCode, text } = started;
            if (text) output('stdout', Buffer.from(text));
            if (!child) { exit(exitCode); return; }
            const p = { sandboxId, handle, child };
            let tooLong = false;
            const limit = setTimeout(() => { tooLong = true; wrong(`a command ran longer than ${commandMs / 1000} s and was stopped`); kill(p); }, commandMs);
            processes.set(id, p);
            channels.set(channelId, p);
            for (const name of ['stdout', 'stderr']) child[name].on('data', (chunk) => output(name, chunk));
            child.stdin.on('error', () => {});
            child.on('error', (err) => { problems.push(`could not start ${body.value.command.slice(0, 80)}: ${err.message}`); exit(127); });
            child.on('close', (code) => { clearTimeout(limit); processes.delete(id); channels.delete(channelId); exit(tooLong ? 124 : code ?? 137); });
            return;
          }
          case 'stdin': proc?.child.stdin.write(body.value); return;
          case 'closeStdin': proc?.child.stdin.end(); return;
          case 'kill': { const p = processes.get(body.value.processId); if (p) kill(p); send(channelId, 'killed'); return; }
          case 'resize': send(channelId, 'resized'); return;
          case 'detach': channels.delete(channelId); send(channelId, 'detached'); return;
          case 'windowUpdate': return;
          default: problems.push(`unknown message on the process socket: ${body.case}`);
        }
      });
    });
  });

  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  const address = `http://127.0.0.1:${server.address().port}`;
  return {
    url: address, imageId, fake, problems, folder, control, processes, failing,
    /** Ends every command, after a scenario failed: the next one shouldn't find its leftovers. */
    stopAll() { for (const p of processes.values()) kill(p); },
    /** The machine goes to sleep, as Archil does with one that has been idle. */
    sleep(id) { killIn(id); fake.forceStatus(id, 'stopped'); },
    async close() {
      for (const p of processes.values()) kill(p);
      for (const ws of sockets.clients) ws.terminate();
      await new Promise((r) => { server.close(r); server.closeAllConnections(); });
    },
  };
}
