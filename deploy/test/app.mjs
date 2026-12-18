// Stands in for one of the three programs. Says what it was asked, byte for byte, and does what TEST_<NAME> tells it to.
import http from 'node:http';
import { rename, writeFile } from 'node:fs/promises';

const name = process.argv[1].match(/(gateway|worker|web)\.mjs$/)[1];
const how = process.env[`TEST_${name.toUpperCase()}`];
const up = (port) => { process.send({ up: true, port }); if (name === 'worker' && how !== 'once') setInterval(() => process.send({ up: true }), 50); };
const server = http.createServer(async (req, res) => {
  const parts = [];
  for await (const p of req) parts.push(p);
  if (req.url.endsWith('/exit')) process.exit(0);
  if (req.url.endsWith('/hang')) for (;;);
  if (req.url === '/healthz') { res.end(); return; }
  if (req.url === '/slack/events' && process.env.TEST_RECEIPT_FILE) {
    // Written whole, then renamed: a reader never sees a half-written receipt.
    await writeFile(`${process.env.TEST_RECEIPT_FILE}.part`, Buffer.concat(parts));
    await rename(`${process.env.TEST_RECEIPT_FILE}.part`, process.env.TEST_RECEIPT_FILE);
  }
  res.writeHead(207, { 'x-from': name, 'set-cookie': ['a=1', 'b=2'] });
  res.end(JSON.stringify({ name, method: req.method, url: req.url, headers: req.rawHeaders, body: Buffer.concat(parts).toString('base64'), env: { origin: process.env.ARCHIE_WEB_URL, host: process.env.ARCHIE_HOST } }));
});
server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => {});
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: test\r\nconnection: upgrade\r\nx-from: ${name}\r\n\r\n`);
  socket.write(head);
  socket.pipe(socket);
});
if (how === 'fail') process.exit(3);
const listen = () => server.listen(0, '127.0.0.1', () => up(server.address().port));
if (how === 'slow') setInterval(() => {}, 1000);
else if (how === 'delayed') setTimeout(listen, 500);
else listen();
process.on('disconnect', () => process.kill(process.pid, 'SIGTERM'));
process.on('SIGTERM', () => { if (how === 'stubborn') return; console.log(`${name} told to stop`); process.exit(0); });
