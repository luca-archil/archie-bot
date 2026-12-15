// The in-memory fake behind an HTTP server that answers like Archil's control plane, so tests can run the real SDK
// and the guard against it. No process connections (those use a websocket to the sandbox itself).
import { createServer } from 'node:http';
import { createFakeArchil } from '../src/fake-archil.js';

/** @param {{ pageSize?: number, intercept?: (req: {method: string, path: string, body: any}) => any }} [o]
 *   intercept may return { status, json }, { status, raw } for any text, 'hang-up', or nothing to let the request through */
export async function startFakeArchil({ pageSize = 2, intercept = () => null } = {}) {
  const fake = createFakeArchil();
  const requests = [];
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
  async function route(method, path, q, body) {
    const ok = (data, status = 200, more = {}) => ({ status, json: { success: true, data, ...more } });
    let m;
    if (path === '/api/disks' && method === 'GET') { const p = page([...fake.disks.values()], q); return ok(p.items.map(diskWire), 200, { nextCursor: p.nextCursor }); }
    if (path === '/api/sandboxes' && method === 'GET') { const p = page([...fake.sandboxes.values()], q); return ok({ sandboxes: p.items.map(sbxWire) }, 200, { nextCursor: p.nextCursor }); }
    if (path === '/api/disks') {
      const same = [...fake.disks.values()].find((d) => d.name === body.name);
      if (same) return ok({ diskId: same.id }); // as documented: 200, the existing disk
      return ok({ diskId: (await fake.createDisk(body)).id }, 201);
    }
    if (path === '/api/images/contexts') return ok({ present: false, upload_url: `${url}/signed-upload`, upload_headers: { 'x-amz-meta-a': 'b' } });
    if (path === '/signed-upload') return ok({});
    if (path === '/api/images') {
      const key = JSON.stringify(body);
      const known = images.get(key);
      if (known) return ok(known, 202);
      const { imageId } = await fake.buildImage({ dockerfile: body.dockerfile });
      const image = { image_id: imageId, status: 'building', created_at: new Date().toISOString() };
      images.set(key, image);
      return ok(image, 202);
    }
    if ((m = /^\/api\/images\/([0-9a-f]+)$/.exec(path))) {
      const image = [...images.values()].find((i) => i.image_id === m[1]);
      return image ? ok(Object.assign(image, { status: 'ready', digest: 'sha256:d' })) : { status: 404, json: { success: false, error: 'not found' } };
    }
    if (path === '/api/sandboxes') {
      return ok(sbxWire(await fake.createSandbox({ name: body.name, imageId: body.image_id, labels: body.labels, mounts: mountsIn(body.mounts) })), 202);
    }
    if ((m = /^\/api\/disks\/([^/]+)$/.exec(path))) {
      if (method === 'DELETE') { await fake.deleteDisk(m[1]); return ok({}); }
      const d = await fake.getDisk(m[1]);
      return d ? ok(diskWire(d)) : { status: 404, json: { success: false, error: 'not found' } };
    }
    if ((m = /^\/api\/sandboxes\/([^/]+)(?:\/(\w+))?$/.exec(path))) {
      if (method === 'DELETE') { await fake.deleteSandbox(m[1]); return { status: 204 }; }
      if (method === 'GET') { const s = await fake.getSandbox(m[1]); return s ? ok(sbxWire(s)) : { status: 404, json: { success: false, error: 'not found' } }; }
      const op = { start: () => fake.startSandbox(m[1], { mounts: mountsIn(body?.mounts) }), stop: () => fake.stopSandbox(m[1]),
        pause: () => fake.pauseSandbox(m[1]), resume: () => fake.resumeSandbox(m[1]) }[m[2]];
      if (op) return ok(sbxWire(await op()));
      return ok({ endpoint: 'ws://127.0.0.1:1', token: 't' });
    }
    if ((m = /^\/(dsk-[^/]+)\/(.+)$/.exec(path)) && method === 'PUT') { await fake.putFile(m[1], m[2], 'x'); return ok({}); }
    return { status: 404, json: { success: false, error: `no route ${method} ${path}` } };
  }
  const server = createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let body = null;
    try { body = JSON.parse(Buffer.concat(chunks).toString()); } catch { /* none, or not JSON */ }
    requests.push({ method: req.method, path: u.pathname, auth: req.headers.authorization, headers: req.headers, body });
    let r;
    try {
      r = intercept({ method: req.method, path: u.pathname, body }) ?? await route(req.method, u.pathname, u.searchParams, body);
    } catch (err) { r = { status: err.status ?? 500, json: { success: false, error: err.message, code: err.code } }; }
    if (r === 'hang-up') { req.socket.destroy(); return; }
    res.writeHead(r.status, { 'content-type': 'application/json' });
    res.end(r.raw ?? (r.json ? JSON.stringify(r.json) : undefined));
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, fake, requests, images, close: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }) };
}
