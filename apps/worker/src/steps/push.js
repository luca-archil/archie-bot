import { dbError } from '@archie/db';
import { isInvited } from '@archie/web/access';
// Notifications on the phones and browsers a person switched them on for: when a bot's question waits for their yes, and when a bot wrote by itself
// (a check-in). A question only when its first card is on archie's page: asked anywhere else, that place tells them. The question and the message are where they always are; this only says that one is there, and by which bot: never what it says.

const EVERY_MS = 3000;
const SWEEP_MS = 60 * 60_000;
const AGAIN_MS = 5000;
const SINCE = "now() - interval '10 minutes'"; // older than that, such as after the worker was off, it is no news
const ANSWERED = "now() - interval '15 seconds'"; // somebody who sees the question right away gets no notification

const SENDS = "to_jsonb(a)->>'alone_id' IS NOT NULL"; // it goes by itself (packages/db/src/works-alone.js): so long after its first card was out (TIME_UP in packages/connectors/src/relay/approvals.js)
const LEFT = "extract(epoch FROM (to_jsonb(a)->>'card_after')::timestamptz - interval '1 minute' - now()) + (to_jsonb(a)->'shown'->>'sends')::numeric / 1000";
const LEAST = 3; // seconds: with less, nobody could stop it any more

const question = (table) => `SELECT 'ask:' || a.id AS about, a.user_id AS "user", CASE WHEN ${SENDS} THEN 'send' ELSE 'ask' END AS kind, b.id AS bot, b.name, coalesce(nullif(b.display_name, ''), b.name) AS title,
    jsonb_build_object('surface', a.card_surface, 'workspaceId', a.card_workspace, 'channelId', a.card_ref->>'channelId') AS "to", CASE WHEN ${SENDS} THEN floor(${LEFT})::int ELSE extract(epoch FROM a.expires_at - now())::int END AS ttl
  FROM ${table} a JOIN bots b ON b.id = a.bot_id AND b.deleted_at IS NULL
  WHERE a.status = 'pending' AND a.card_ref IS NOT NULL AND a.card_surface = 'web' AND a.expires_at > now() AND a.created_at > ${SINCE} AND a.created_at < ${ANSWERED}`;
// said_at is written before the message goes out and taken back when it surely didn't, all while the check-in is running.
const NEWS = `SELECT n.* FROM (${question('tool_approvals')} UNION ALL ${question('asked_changes')}
  UNION ALL SELECT 'in:' || c.id || ':' || extract(epoch FROM c.said_at), c.user_id, 'in', b.id, b.name, coalesce(nullif(b.display_name, ''), b.name), b.home_channel, 14400
    FROM bot_check_ins c JOIN bots b ON b.id = c.bot_id AND b.deleted_at IS NULL WHERE c.said_at > ${SINCE} AND c.status = 'waiting' AND b.home_channel IS NOT NULL) n
  JOIN users u ON u.id = n."user" AND u.deleting_at IS NULL WHERE NOT EXISTS (SELECT 1 FROM push_notices p WHERE p.about = n.about)`;

/** @type {import('@archie/core').CreateStep} */
export default function createPushStep({ db, surfaceOf, origin, log, allowed, push = null, againMs = AGAIN_MS }) {
  const rows = async (sql, params = []) => (await db.query(sql, params)).rows;
  let busy = null;
  let at = 0;
  let sweepAt = 0;

  /**
   * Once more when the service said it was too busy, and then no more: the message itself is there. After any other failure, such as no answer in
   * time, it may have been taken. Each time only if this person still has it switched on there: they may have signed out since,
   * or they, or the chat account they signed in with there, may have been taken off the list (as live() in apps/web/src/server.js looks at it).
   */
  async function send(user, id, notice, { until, ...o }) { // until: when it is no news any more, by this clock
    for (const last of [false, true]) {
      try {
        const there = async () => (await rows('SELECT * FROM push_targets($1) WHERE id = $2', [user, id]))[0];
        const [surface, externalUserId] = (await there())?.opened_by?.split(':') ?? [];
        if ((surface && !await allowed({ surface, externalUserId }, db)) || !await isInvited(db, user, allowed)) return;
        const device = await there(); // last, with nothing to wait for after it: the list may have taken its time
        if (!device) return;
        const left = until === undefined ? o.ttl : Math.floor((until - Date.now()) / 1000);
        if (until !== undefined && left < LEAST) return;
        const how = await push(device, { ...notice, to: id }, { ...o, ttl: left });
        if (how === 'gone') await rows('SELECT push_gone($1)', [id]);
        if (how === 'refused') log('notification refused', { service: new URL(device.endpoint).hostname });
        return;
      } catch (err) {
        if (last || err.name !== 'PushBusy') { log('notification not sent', { error: err.name }); return; }
        await new Promise((resolve) => { setTimeout(resolve, againMs).unref(); });
      }
    }
  }

  async function tell(n) {
    const until = n.kind === 'send' ? Date.now() + n.ttl * 1000 : undefined;
    const devices = await rows('SELECT * FROM push_targets($1)', [n.user]);
    if (!devices.length || !await isInvited(db, n.user, allowed)) return;
    const surface = await surfaceOf(n.to);
    const url = new URL(surface?.chatUrl?.({ ...n.to, bot: n.name }) ?? '/', origin).href; // where it waits for them
    // Written down first: twice is worse than not at all, for something that is also in their chat.
    if (!(await rows('INSERT INTO push_notices (about, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING 1', [n.about, n.user])).length) return;
    const notice = { title: n.title, body: { ask: 'Needs your OK', send: 'Is about to send something' }[n.kind] ?? 'Wrote to you', tag: `${n.kind === 'in' ? 'in' : 'ask'}:${n.bot}`, url };
    await Promise.all(devices.map(({ id }) => send(n.user, id, notice, { ttl: n.ttl, urgent: n.kind !== 'in', until })));
  }

  return {
    name: 'push',
    async tick() {
      if (!push || busy || Date.now() < at) return;
      at = Date.now() + EVERY_MS;
      busy = (async () => {
        if (Date.now() >= sweepAt) {
          await rows("DELETE FROM push_notices WHERE created_at < now() - interval '1 day'");
          sweepAt = Date.now() + SWEEP_MS;
        }
        await Promise.all((await rows(NEWS)).map((n) => tell(n).catch((err) => log('notification failed', dbError(err)))));
      })().catch((err) => log('notifications failed', dbError(err))).finally(() => { busy = null; });
    },
  };
}
