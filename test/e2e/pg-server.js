// Postgres for the whole app without installing it: PGlite behind a small Postgres server. The app's three programs
// connect with the normal driver. PGlite has one session, so clients take turns: one batch, or one transaction, each.
// That hides races between real connections; set TEST_DATABASE_URL (a socket folder, see run.js) for a real one.
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { connect } from '@archie/db';

const message = (type, ...parts) => {
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(5);
  head.write(type, 0, 'latin1');
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
};
const int = (n) => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };
const text = (...words) => Buffer.from(words.map((w) => `${w}\0`).join(''));
const WELCOME = Buffer.concat([
  message('R', int(0)),
  ...Object.entries({ server_version: '17.0', server_encoding: 'UTF8', client_encoding: 'UTF8', DateStyle: 'ISO, MDY', integer_datetimes: 'on', standard_conforming_strings: 'on', TimeZone: 'UTC' })
    .map(([k, v]) => message('S', text(k, v))),
  message('K', int(1), int(1)),
  message('Z', Buffer.from('I')),
]);

/** The transaction status in the last ReadyForQuery of an answer: I(dle), T(ransaction) or E(rror in one). */
function statusOf(answer) {
  let status = null;
  for (let at = 0; at + 5 <= answer.length; at += 1 + answer.readInt32BE(at + 1)) {
    if (answer[at] === 0x5a) status = String.fromCharCode(answer[at + 5]);
  }
  return status;
}

// The account_deletion_ routines make their changes behind a SELECT.
const CHANGE = /\b(INSERT|UPDATE|DELETE|BEGIN|account_deletion_[a-z]+)\b/i;

async function servePglite(happened) {
  const db = await PGlite.create();
  const sockets = new Set();
  const waiting = [];
  let holder = null;
  const take = (who) => new Promise((resolve) => {
    if (!holder || holder === who) { holder = who; resolve(); } else waiting.push({ who, resolve });
  });
  const release = () => {
    const next = waiting.shift();
    holder = next?.who ?? null;
    next?.resolve();
  };

  const server = net.createServer((socket) => {
    const me = {};
    let buf = Buffer.alloc(0);
    let started = false;
    let batch = [];
    let inTransaction = false;
    let sent = ''; // in this batch or transaction
    let work = Promise.resolve();
    const run = (data) => {
      work = work.then(async () => {
        // Also before a change, so that a step that isn't seen here (the key file) can't run into the next one.
        if (!inTransaction && CHANGE.test(data.toString('latin1')) && await happened()) return;
        await take(me);
        const answer = Buffer.from(await db.execProtocolRaw(data));
        inTransaction = (statusOf(answer) ?? 'I') !== 'I';
        sent += data.toString('latin1');
        if (!inTransaction) {
          release();
          const changed = CHANGE.test(sent) && !/\bROLLBACK\b/i.test(sent);
          sent = '';
          if (changed) await happened();
        }
        if (!socket.destroyed) socket.write(answer);
      }).catch((err) => { console.error('e2e database:', err); if (holder === me) release(); socket.destroy(); });
    };
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => {
      sockets.delete(socket);
      // As Postgres does when a client goes away in the middle of a transaction.
      work = work.then(async () => { if (inTransaction) { await db.exec('ROLLBACK'); release(); } }).catch(() => {});
    });
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const at = started ? 1 : 0;
        if (buf.length < at + 4) return;
        const size = at + buf.readInt32BE(at);
        if (buf.length < size) return;
        const one = buf.subarray(0, size);
        buf = buf.subarray(size);
        if (!started) {
          if (one.readInt32BE(4) === 80877103) { socket.write('N'); continue; } // asks for TLS
          started = true;
          socket.write(WELCOME);
          continue;
        }
        const type = String.fromCharCode(one[0]);
        if (type === 'X') { socket.end(); return; }
        batch.push(one);
        if (type === 'S' || type === 'Q') { run(Buffer.concat(batch)); batch = []; }
      }
    });
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  return {
    url: `postgres://e2e:e2e@127.0.0.1:${server.address().port}/e2e`,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((r) => { server.close(r); });
      await db.close();
    },
  };
}

/**
 * An empty database for one test: its own schema in TEST_DATABASE_URL, or PGlite.
 * @param {() => any} happened  PGlite only: called before a change, and when it is saved but the app isn't told yet. It says
 *   whether the app is gone now, and then a change that hadn't begun isn't made
 */
export async function startDatabase(happened = () => {}) {
  const real = process.env.TEST_DATABASE_URL;
  if (!real) return servePglite(happened);
  const schema = `e2e_${randomBytes(6).toString('hex')}`;
  const admin = await connect(real);
  await admin.exec(`CREATE SCHEMA ${schema}`);
  const url = new URL(real);
  url.searchParams.set('options', `-c search_path=${schema}`);
  return {
    url: url.href.replaceAll('+', '%20'),
    async close() { await admin.exec(`DROP SCHEMA ${schema} CASCADE`); await admin.close(); },
  };
}
