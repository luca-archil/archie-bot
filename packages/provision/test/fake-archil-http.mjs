// The in-memory fake behind an HTTP server that answers like Archil's control plane, so tests can run the real SDK
// and the guard against it. Exec works the same way as there: a token for one sandbox, then a websocket straight to
// it. What the command does is up to onExec; nothing is executed.
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import { ClientFrameSchema, Exit_Status, ServerFrameSchema } from '@archildata/api-types/process';
import { createFakeArchil } from '../src/fake-archil.js';

/** @param {{ pageSize?: number, intercept?: (req: {method: string, path: string, body: any}) => any,
 *   onExec?: (x: { sandboxId: string, command: string, user: string, env: object }) => { stdout?: string, exitCode?: number } }} [o]
 *   intercept may return { status, json }, { status, raw } for any text, 'hang-up', or nothing to let the request through */
export async function startFakeArchil({ pageSize = 2, intercept = () => null, onExec = () => ({}) } = {}) {
  const fake = createFakeArchil();
  const requests = [];
  const tokens = new Map(); // exec token → the sandbox it is for
  const images = new Map(); // build request → image, as Archil reuses one for the same Dockerfile and context
  const diskWire = (d) => ({ id: d.id, name: d.name });
  const sbxWire = (s) => ({ sandbox_id: s.id, name: s.name, status: s.status, labels: s.labels, created_at: 0, last_active_at: 0,
    mounts: s.mounts.map((m) => ({ disk_id: m.diskId, path: m.path, read_only: m.readOnly })) });
  const mountsIn = (ms) => ms?.map((m) => ({ diskId: m.disk_id, path: m.path, readOnly: !!m.read_only }));
  const page = (items, q) => {
    const named = q.get('name') ? items.filter((x) => x.name === q.get('name')) : items;
    const from = Number(q.get('cursor') ?? 0);
    const next = from + pageSize;
    return { items: named.slice(from, next), nextCursor: next < named.length ? String(next) : undefined };
  };
  async function route(method, path, q, body, { headers, rawBody }) {
    const ok = (data, status = 200, more = {}) => ({ status, json: { success: true, data, ...more } });
    let m;
    if (path === '/api/disks' && method === 'GET') { const p = page([...fake.disks.values()], q); return ok(p.items.map(diskWire), 200, { nextCursor: p.nextCursor }); }
    if (path === '/api/sandboxes' && method === 'GET') { const p = page([...fake.sandboxes.values()], q); return ok({ sandboxes: p.items.map(sbxWire) }, 200, { nextCursor: p.nextCursor }); }
    if (path === '/api/disks') {
      const same = [...fake.disks.values()].find((d) => d.name === body.name);
      if (same) return ok({ diskId: same.id }); // as documented: 200, the existing disk
      return ok({ diskId: (await fake.createDisk(body)).id }, 201);
    }
    // content-length is our best guess at what stopped the first real run: the SDK's HTTP library refuses to send one.
    if (path === '/api/images/contexts') {
      return ok({ present: false, upload_url: `${url}/signed-upload?X-Amz-Signature=secret-signature`,
        upload_headers: { 'content-length': String(body.size_bytes), 'x-amz-checksum-sha256': 'secret-checksum' } });
    }
    if (path === '/signed-upload') {
      const signed = headers['content-length'] === String(rawBody.length) && headers['x-amz-checksum-sha256'] === 'secret-checksum';
      return signed ? { status: 200 } : { status: 403, raw: '<Error><Code>SignatureDoesNotMatch</Code></Error>' };
    }
    if (path === '/api/images') {
      const key = JSON.stringify(body);
      const known = images.get(key);
      if (known) return ok(known, 202);
      const { imageId } = await fake.buildImage({ dockerfile: body.dockerfile });
      const source = `dockerfile@sha256:${createHash('sha256').update(body.dockerfile).update(Buffer.from([0])).update(body.context ?? '').digest('hex')}`;
      const image = { image_id: imageId, source, status: 'building', created_at: new Date().toISOString() };
      images.set(key, image);
      return ok(image, 202);
    }
    if ((m = /^\/api\/images\/([0-9a-f]+)$/.exec(path))) {
      const image = [...images.values()].find((i) => i.image_id === m[1]);
      return image ? ok(Object.assign(image, { status: 'ready', digest: 'sha256:d' })) : { status: 404, json: { success: false, error: 'not found' } };
    }
    if (path === '/api/sandboxes') {
      return ok(sbxWire(await fake.createSandbox({ name: body.name, imageId: body.image_id, labels: body.labels, network: body.network, mounts: mountsIn(body.mounts) })), 202);
    }
    if ((m = /^\/api\/disks\/([^/]+)$/.exec(path))) {
      if (method === 'DELETE') { await fake.deleteDisk(m[1]); return ok({}); }
      const d = await fake.getDisk(m[1]);
      return d ? ok(diskWire(d)) : { status: 404, json: { success: false, error: 'not found' } };
    }
    if ((m = /^\/api\/sandboxes\/([^/]+)\/network$/.exec(path)) && ['GET', 'PUT'].includes(method)) {
      if (method === 'PUT') await fake.updateNetwork(m[1], body);
      return ok(await fake.getNetwork(m[1]));
    }
    if ((m = /^\/api\/sandboxes\/([^/]+)(?:\/(\w+))?$/.exec(path))) {
      if (method === 'DELETE') { await fake.deleteSandbox(m[1]); return { status: 204 }; }
      if (method === 'GET') { const s = await fake.getSandbox(m[1]); return s ? ok(sbxWire(s)) : { status: 404, json: { success: false, error: 'not found' } }; }
      const op = { start: () => fake.startSandbox(m[1], { mounts: mountsIn(body?.mounts) }), stop: () => fake.stopSandbox(m[1]),
        pause: () => fake.pauseSandbox(m[1]), resume: () => fake.resumeSandbox(m[1]) }[m[2]];
      if (op) return ok(sbxWire(await op()));
      const token = randomUUID();
      tokens.set(token, m[1]);
      return ok({ endpoint: url.replace('http:', 'ws:') + '/connect', token });
    }
    // Serverless exec on a disk: only the file write the client sends (fileWriteCommand), read back from its command.
    if ((m = /^\/api\/disks\/([^/]+)\/exec$/.exec(path)) && method === 'POST') {
      const c = String(body?.command);
      const name = /\nmv -fT "\$t\/f" '([^']+)'\n/.exec(c)?.[1];
      const key = name && `${/\ncd -P '([^']+)'\n/.exec(c)?.[1]?.concat('/') ?? ''}${name}`;
      const b64 = /\nprintf %s '([A-Za-z0-9+/=]*)' \| base64 -d > /.exec(c)?.[1];
      const [, uid, gid] = /= '(\d+):(\d+)' \]; then as=;/.exec(c) ?? [];
      const mode = /\nchmod ([0-7]+) /.exec(c)?.[1];
      if (!key || b64 === undefined || !uid || !mode) return ok({ exitCode: 127, stdout: '', stderr: 'not a file write', timing: { totalMs: 1, queueMs: 0, executeMs: 1 } });
      await fake.putFile(m[1], key, Buffer.from(b64, 'base64').toString('utf8'), { uid: Number(uid), gid: Number(gid), mode: parseInt(mode, 8) });
      return ok({ exitCode: 0, stdout: '', stderr: '', timing: { totalMs: 1, queueMs: 0, executeMs: 1 } });
    }
    return { status: 404, json: { success: false, error: `no route ${method} ${path}` } };
  }
  const server = createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks);
    let body = null;
    try { body = JSON.parse(rawBody.toString()); } catch { /* none, or not JSON */ }
    requests.push({ method: req.method, path: u.pathname, search: u.search, auth: req.headers.authorization, headers: req.headers, body, rawBody });
    let r;
    try {
      r = await intercept({ method: req.method, path: u.pathname, body, images }) ?? await route(req.method, u.pathname, u.searchParams, body, { headers: req.headers, rawBody });
    } catch (err) { r = { status: err.status ?? 500, json: { success: false, error: err.message, code: err.code } }; }
    if (r === 'hang-up') { req.socket.destroy(); return; }
    res.writeHead(r.status, { 'content-type': 'application/json' });
    res.end(r.raw ?? (r.json ? JSON.stringify(r.json) : undefined));
  });
  server.on('upgrade', (req, socket) => {
    const [protocol, token] = (req.headers['sec-websocket-protocol'] ?? '').split(/,\s*/);
    const sandboxId = tokens.get(token?.replace('archil.token.', ''));
    if (fake.sandboxes.get(sandboxId)?.status !== 'running') { socket.destroy(); return; }
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: ${protocol}\r\n\r\n`);
    socket.on('error', () => {});
    const send = (channelId, body) => {
      const data = toBinary(ServerFrameSchema, create(ServerFrameSchema, { channelId, body }));
      const head = data.length < 126 ? Buffer.from([0x82, data.length]) : Buffer.from([0x82, 126, data.length >> 8, data.length & 255]);
      socket.write(Buffer.concat([head, data]));
    };
    const receive = async ({ channelId, body }) => {
      if (body.case === 'detach') send(channelId, { case: 'detached', value: {} });
      if (body.case !== 'start') return;
      const { command, user, env } = body.value;
      send(channelId, { case: 'started', value: { processId: randomUUID() } });
      const { stdout = '', exitCode = 0 } = await onExec({ sandboxId, command, user, env });
      const data = Buffer.from(stdout); // a test's output fits in one frame
      if (data.length) send(channelId, { case: 'stdout', value: { offset: 0n, data } });
      send(channelId, { case: 'exit', value: { status: exitCode ? Exit_Status.FAILED : Exit_Status.COMPLETED, exitCode, cursor: BigInt(data.length) } });
    };
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) { // client frames are always masked
        if (buf.length < 2) return;
        let len = buf[1] & 127;
        const at = len === 126 ? 4 : len === 127 ? 10 : 2;
        if (buf.length < at + 4) return;
        if (len === 126) len = buf.readUInt16BE(2);
        if (len === 127) len = Number(buf.readBigUInt64BE(2));
        if (buf.length < at + 4 + len) return;
        const data = buf.subarray(at + 4, at + 4 + len).map((b, i) => b ^ buf[at + (i % 4)]);
        const op = buf[0] & 15;
        buf = buf.subarray(at + 4 + len);
        if (op === 8) { socket.end(Buffer.from([0x88, 0])); return; }
        if (op === 2) receive(fromBinary(ClientFrameSchema, data));
      }
    });
    sockets.add(socket.on('close', () => sockets.delete(socket)));
  });
  const sockets = new Set();
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, fake, requests, images, close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(r); server.closeAllConnections(); }) };
}
