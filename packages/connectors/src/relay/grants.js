// The credential a bot's run has for one tool: short-lived, for exactly this owner, bot, run and tool as it was when it was
// made (its vault entry and address). Only a hash is kept. It is good only while all of that still holds: the check below
// looks at the live rows every time, so ending the run, taking the tool away from the bot, disconnecting it, signing in again
// or deleting the bot or the account ends it at once.
import { createHash, randomBytes } from 'node:crypto';
import { ALONE as WORKS_ALONE, aloneStands, GUEST_TOOL_HOSTS, whereStill } from '@archie/db';

export const GRANT_MS = 45 * 60_000; // a run ends at 40 minutes at the latest (provision/clock.js), waits for cards included; the grant dies with its run, claim and lease long before that in practice
const hash = (token) => createHash('sha256').update(token).digest('hex');
const MAIL_HOST = 'gmailmcp.googleapis.com'; // Gmail, as the Tools page connects it
export const TOKEN = /^[A-Za-z0-9_-]{43}$/;
/** Is what this grant (g) was made for still going on, under the claim it was made with: the run, unless its owner asked for it to be stopped, or the message from somebody else (guest_grant_live, migrations 0039 and 0097: also, do others still get an answer there)? */
const going = (now) => `(CASE WHEN g.run_id IS NULL THEN guest_grant_live(g.id) ELSE EXISTS (SELECT 1 FROM runs r
            WHERE r.id = g.run_id AND r.user_id = g.user_id AND r.bot_id = g.bot_id AND r.status = 'running' AND r.claim_id = g.claim_id AND r.lease_until > ${now} AND r.stop_asked_at IS NULL) END)`;
export const GOING = going('now()');
/** The same by the clock, in a transaction that may have waited: now() is when it began. Only for the worker, which may read the guest's lease. */
export const GOING_BY_CLOCK = `(${going('clock_timestamp()')}
            AND (g.run_id IS NOT NULL OR EXISTS (SELECT 1 FROM guest_messages gm WHERE gm.id = g.guest_id AND gm.lease_until > clock_timestamp())))`;

/** The card went to, and a press or use comes from, the person's recorded DM still: same owner, identity, app (surface and workspace), recipient and channel. */
export const RECIPIENT = (a) => `EXISTS (SELECT 1 FROM owner_dms d WHERE d.user_id = ${a}.user_id AND d.surface = ${a}.card_surface AND d.workspace_id = ${a}.card_workspace
    AND d.external_user_id = ${a}.card_actor AND d.channel_id = ${a}.card_ref->>'channelId' AND d.verif = ${a}.card_dm)`;
/** Nobody pressed anything for it (a: tool_approvals): its bot still works on its own and can't know their mail, also as of now, and the card it may have had is still in a direct message of theirs. otherwise: what else allows it. */
export const unaskedOr = (a, otherwise) => `CASE WHEN ${a}.unasked THEN ${aloneStands(a)} AND NOT ${readsMailSql({ userId: `${a}.user_id`, botId: `${a}.bot_id`, runId: `${a}.run_id` })} AND NOT ${knowsMailSql({ userId: `${a}.user_id`, botId: `${a}.bot_id` })} AND (NOT coalesce(${a}.shown ? 'sends', false) OR ${RECIPIENT(a)}) ELSE ${otherwise} END`;
/**
 * Can this bot have words of the person's mail? Gmail is on for it, or this run got at it (had_mail), and may have read some before it was
 * turned off or disconnected. The same for each run the job was handed on from, and for a bot one of these shares a folder with: its files can say what it read.
 * Whether Gmail works just now makes no difference. Each is SQL for an id.
 */
export const readsMailSql = ({ userId, botId, runId }) => `(WITH RECURSIVE line AS (
          SELECT id, bot_id, had_mail, handed_from FROM runs WHERE id = ${runId} AND user_id = ${userId}
          UNION SELECT r.id, r.bot_id, r.had_mail, r.handed_from FROM runs r JOIN line l ON r.id = l.handed_from WHERE r.user_id = ${userId}),
        part AS (SELECT ${botId} AS bot_id UNION SELECT bot_id FROM line),
        near AS (SELECT bot_id FROM part UNION SELECT other.bot_id FROM part JOIN shared_folder_bots mine ON mine.bot_id = part.bot_id
          JOIN shared_folders f ON f.id = mine.folder_id AND f.deleted_at IS NULL JOIN shared_folder_bots other ON other.folder_id = f.id)
        SELECT EXISTS (SELECT 1 FROM line WHERE had_mail)
          OR EXISTS (SELECT 1 FROM near JOIN bot_connections bc ON bc.bot_id = near.bot_id AND bc.user_id = ${userId} JOIN connections c ON c.id = bc.connection_id AND c.host = '${MAIL_HOST}'))`;
/**
 * Can this bot still know something of the person's mail from before? Its conversations go on and what was said is recalled, also after Gmail was
 * turned off for it. So: Gmail is on for it or one of its runs ever got at mail (or may have, before that was kept: mail_unknown), or that is so for a bot that ever handed it work or ever had a
 * folder it had too (folder_bots_ever: also one of them taken out since, or the folder deleted), and so on from bot to bot. For what may go to more places than the one card (approvals.js). Each is SQL for an id.
 */
export const knowsMailSql = ({ userId, botId }) => `(WITH RECURSIVE kin AS (
          SELECT ${botId} AS bot_id
          UNION SELECT n.bot_id FROM kin CROSS JOIN LATERAL (
            SELECT f.bot_id FROM runs r JOIN runs f ON f.id = r.handed_from AND f.user_id = r.user_id WHERE r.bot_id = kin.bot_id AND r.user_id = ${userId}
            UNION ALL SELECT other.bot_id FROM folder_bots_ever mine JOIN folder_bots_ever other ON other.folder_id = mine.folder_id WHERE mine.bot_id = kin.bot_id) n)
        SELECT EXISTS (SELECT 1 FROM kin JOIN runs r ON r.bot_id = kin.bot_id AND r.user_id = ${userId} AND r.had_mail)
          OR EXISTS (SELECT 1 FROM kin JOIN bots b ON b.id = kin.bot_id AND b.mail_unknown)
          OR EXISTS (SELECT 1 FROM kin JOIN bot_connections bc ON bc.bot_id = kin.bot_id AND bc.user_id = ${userId} JOIN connections c ON c.id = bc.connection_id AND c.host = '${MAIL_HOST}'))`;
/** A call that goes by itself when its time is up (a: tool_approvals): it is, and nobody stopped it. Or Send now was pressed just then. ms: as TIME_UP in approvals.js. */
const waits = (ms) => `a.alone_id IS NOT NULL AND a.shown ? 'sends' AND a.outcome IS NULL AND a.dispatched_at IS NULL AND a.expires_at > now() AND (a.status = 'approved'
          OR (a.status = 'pending' AND a.card_ref IS NOT NULL AND a.card_after - interval '1 minute' + ${Number(ms)} * interval '1 millisecond' <= now()))`;
const HELD_MS = 5000; // somebody else has that row for a moment
/** Where a bot's own app is, by service. */
const APPS = Object.freeze({ discord: 'bot_discord_apps', slack: 'bot_slack_apps' });

/** Does the owner alone read what this grant's run answers: a direct message (placeOf in the worker's talk.js)? False for somebody else's message and whenever it isn't known. */
const ALONE = `coalesce((SELECT r.reply_to->'private' = 'true'::jsonb OR (coalesce(r.reply_to->>'externalUserId', '') <> '' AND coalesce(r.reply_to->>'channelId', '') = '')
            FROM runs r WHERE r.id = g.run_id), false)`;
/** Where this grant's run answers, all that says who can read it, or null when that isn't known. */
const TO = `(SELECT jsonb_build_object('surface', r.reply_to->'surface', 'via', r.reply_to->'via', 'workspaceId', r.reply_to->'workspaceId', 'channelId', r.reply_to->'channelId',
              'threadId', r.reply_to->'threadId', 'externalUserId', r.reply_to->'externalUserId', 'private', r.reply_to->'private',
              'react', jsonb_build_object('channelId', r.reply_to->'react'->'channelId'))
            FROM runs r WHERE r.id = g.run_id AND coalesce(r.reply_to->>'surface', '') <> '' AND coalesce(r.reply_to->>'channelId', '') <> '')`;

/** @param {{ db: { query: Function } }} o */
/**
 * @param {{ db: { query: Function }, ttlMs?: number, eligible?: (userId: string) => Promise<boolean> }} o
 *   eligible: is this person still on the list of people archie serves AND on the list for connected tools? Asked at every mint and every
 *   check, so someone taken off either list loses what their bots hold at once, even with the bot's access in place. Without it: everyone.
 */
/**
 * "This person still has an identity on every one of these lists", as SQL, so it is decided in the same statement as the rest.
 * Each list is an array of 'surface:external id' (the same entries allowList() takes). Parameters from `first` on, one per list.
 * IN_DATABASE instead of lists: the database's own list (people_may, migration 0029), general and tools. It locks out changes to
 * that list until the statement is over, so a removal comes before what the statement lets through or after it. No parameters.
 */
export const IN_DATABASE = 'database';
export const listedSql = (user, first, lists) => (lists === IN_DATABASE ? ['false', 'true'].map((tools) => `people_may(li.surface || ':' || li.external_user_id, ${tools})`)
  : lists.map((_, n) => `li.surface || ':' || li.external_user_id = ANY($${first + n}::text[])`))
  .map((on) => ` AND EXISTS (SELECT 1 FROM identities li WHERE li.user_id = ${user} AND ${on})`).join('');
export const listParams = (lists) => (lists === IN_DATABASE ? [] : lists);

/**
 * Keeps with a run that its bot shares a folder with one that has Gmail, so what it read there can be mail. The worker says it as the run starts and
 * before each job it hands over: the folder or that Gmail can be taken away while the job still waits, and its words stay the same (readsMail).
 */
export const noteMail = (rows, runId) => rows(`UPDATE runs r SET had_mail = true WHERE r.id = $1 AND NOT r.had_mail AND EXISTS (SELECT 1 FROM shared_folder_bots mine
    JOIN shared_folders f ON f.id = mine.folder_id AND f.deleted_at IS NULL JOIN shared_folder_bots other ON other.folder_id = f.id
    JOIN bot_connections bc ON bc.bot_id = other.bot_id JOIN connections c ON c.id = bc.connection_id AND c.host = $2
  WHERE mine.bot_id = r.bot_id)`, [runId, MAIL_HOST]);

export function createGrants({ db, ttlMs = GRANT_MS, eligible = async () => true, lists = [], countMs = WORKS_ALONE.countMs }) {
  const WAITS = waits(countMs);
  return {
    /**
     * Every tool this bot may use, for one run under the claim the worker holds: one grant each, tokens returned only here.
     * A tool the bot may no longer use, or a run that is not running under that claim and lease, gives nothing.
     * @returns {Promise<{ connectionId: string, token: string, id: string }[]>}
     */
    async mintForRun({ userId, botId, runId, claimId }) {
      if (!await eligible(userId)) return [];
      const { rows } = await db.query(`SELECT bc.connection_id FROM bot_connections bc JOIN connections c ON c.id = bc.connection_id AND c.user_id = bc.user_id
        WHERE bc.bot_id = $1 AND bc.user_id = $2 AND c.provider LIKE 'mcp:%' AND c.status = 'active' AND c.taken_off_at IS NULL ORDER BY c.created_at, c.id`, [botId, userId]);
      const out = [];
      for (const { connection_id: connectionId } of rows) {
        const g = await this.mint({ userId, botId, runId, connectionId, claimId });
        if (g) out.push({ connectionId, ...g });
      }
      return out;
    },

    /** For the worker, for the run it holds the claim of: a grant for this run and tool. Null if the run is not running under that claim and lease, or the bot may not use the tool. */
    async mint({ userId, botId, runId, connectionId, claimId }) {
      if (!await eligible(userId)) return null;
      const token = randomBytes(32).toString('base64url');
      let rows;
      try {
        // First, so a run that has Gmail is always known to have it, also once Gmail is disconnected and its grants are gone (readsMail).
        await db.query(`UPDATE runs SET had_mail = true WHERE id = $1 AND user_id = $2 AND NOT had_mail
          AND EXISTS (SELECT 1 FROM connections c WHERE c.id = $3 AND c.user_id = $2 AND c.host = $4)`, [runId, userId, connectionId, MAIL_HOST]);
        ({ rows } = await db.query('SELECT mint_relay_grant($1, $2, $3, $4, $5, $6, $7) AS id', [hash(token), userId, botId, runId, connectionId, claimId, ttlMs]));
      } catch (err) {
        if (err.code === '23505' || err.code === '22P02') return null; // another grant for this run and tool was made at the same moment (that one stands), or not an id
        throw err;
      }
      return rows[0]?.id ? { token, id: rows[0].id } : null;
    },

    /**
     * The same for one message from somebody else (guest_messages) that the worker holds the claim of, and only for a tool the owner lets others use
     * through this bot (GUEST_TOOL_HOSTS). rev: bots.guest_tools_rev as the worker read it. Once for each message: it is never tried again.
     */
    async mintForGuest({ userId, botId, guestId, connectionId, claimId, rev }) {
      if (!await eligible(userId)) return null;
      const token = randomBytes(32).toString('base64url');
      const { rows } = await db.query(`INSERT INTO relay_grants (token_hash, user_id, bot_id, guest_id, guest_tools_rev, connection_id, secret_ref, url, expires_at, claim_id, access_gen, conn_gen)
        SELECT $1, m.user_id, m.bot_id, m.id, b.guest_tools_rev, c.id, c.secret_ref, c.url, now() + $8 * interval '1 millisecond', m.claim_id, bc.access_gen, c.conn_gen
          FROM guest_messages m
            JOIN bots b ON b.id = m.bot_id AND b.user_id = m.user_id AND b.deleted_at IS NULL AND b.guest_tools_rev = $7
            JOIN users u ON u.id = m.user_id AND u.deleting_at IS NULL
            JOIN bot_connections bc ON bc.bot_id = m.bot_id AND bc.user_id = m.user_id AND bc.connection_id = $5
            JOIN connections c ON c.id = bc.connection_id AND c.user_id = m.user_id AND c.provider LIKE 'mcp:%' AND c.status = 'active' AND c.taken_off_at IS NULL
          WHERE m.id = $4 AND m.user_id = $2 AND m.bot_id = $3 AND m.status = 'running' AND m.claim_id = $6 AND m.lease_until > now()
            AND only_there(m.reply_to) IS DISTINCT FROM 'owner' AND NOT quiet_there(m.reply_to)
            AND EXISTS (SELECT 1 FROM jsonb_each_text($9) t WHERE t.key = ANY (b.guest_tools) AND t.value = c.host)
          FOR SHARE OF m, c
        ON CONFLICT DO NOTHING RETURNING id`, [hash(token), userId, botId, guestId, connectionId, claimId, rev, ttlMs, JSON.stringify(GUEST_TOOL_HOSTS)]);
      return rows[0] ? { token, id: rows[0].id } : null;
    },

    /** @returns {Promise<{ grantId: string, userId: string, botId: string, runId: string|null, guestId: string|null, alone: boolean, to: object|null, connection: object }|null>} for a run or for a message from somebody else, never both; null for every reason alike */
    async check(token) {
      if (typeof token !== 'string' || !TOKEN.test(token)) return null;
      const { rows: [r] } = await db.query(`SELECT g.id AS grant_id, g.user_id, g.bot_id, g.run_id, g.guest_id, g.access_gen, c.conn_gen, ${ALONE} AS alone, ${TO} AS reply_to, c.id, c.name, c.url, c.host, c.auth, c.secret_ref, c.expires_at
        FROM relay_grants g
          JOIN bots b ON b.id = g.bot_id AND b.user_id = g.user_id AND b.deleted_at IS NULL
          JOIN users u ON u.id = g.user_id AND u.deleting_at IS NULL
          JOIN bot_connections bc ON bc.bot_id = g.bot_id AND bc.connection_id = g.connection_id AND bc.user_id = g.user_id AND bc.access_gen = g.access_gen
          JOIN connections c ON c.id = g.connection_id AND c.user_id = g.user_id AND c.status = 'active' AND c.taken_off_at IS NULL
            AND c.secret_ref IS NOT DISTINCT FROM g.secret_ref AND c.url = g.url AND c.conn_gen = g.conn_gen
        WHERE g.token_hash = $1 AND g.revoked_at IS NULL AND g.expires_at > now() AND ${GOING}`, [hash(token)]);
      if (!r || !await eligible(r.user_id)) return null;
      return { grantId: r.grant_id, userId: r.user_id, botId: r.bot_id, runId: r.run_id, guestId: r.guest_id, alone: r.alone === true, to: r.reply_to, accessGen: r.access_gen,
        connection: { id: r.id, conn_gen: r.conn_gen, name: r.name, url: r.url, host: r.host, auth: r.auth, secret_ref: r.secret_ref, expires_at: r.expires_at } };
    },

    /**
     * The very last look before something goes out with a bot's own app (platform.js): the run and its grant, the app as it was, who reads the answer, and the yes, if one was
     * needed. One statement that waits for nothing, so that none of them can end while another is looked at. The lists of people are in it too, and not asked about beforehand (eligible).
     * In the database, reading them takes a lock: it is only tried for, and while somebody is changing them nothing goes.
     * take: nobody pressed anything and its time is up, so it still waits and can still be stopped. Then this same statement is what lets it go, together with all the rest: it marks it, or finds it
     * stopped. It doesn't wait for a press that is being written down (or anything else that has the row), which would make the rest old: it looks again, at everything.
     * @param {{ token: string, userId: string, service: 'discord'|'slack', gen: number, approval?: string|null, take?: boolean }} o   approval: already marked as going out, unless take
     * @returns {Promise<{ alone: boolean, to: object|null, silent: string[], known: string[]|null }|{ busy: true }|null>} silent: the channels this bot is silent in; known: the only ones it isn't silent in, if that is so; null: it must not go; busy: nor now, the lists are being changed
     */
    async goes({ token, userId, service, gen, approval = null, take = false }) {
      if (typeof token !== 'string' || !TOKEN.test(token) || !Object.hasOwn(APPS, service) || (take && !approval)) return null;
      if (take && !lists.length && !await eligible(userId)) return null;
      const query = `WITH ${take ? `mine AS MATERIALIZED (SELECT a.* FROM tool_approvals a WHERE a.id = $4 AND ${WAITS} FOR NO KEY UPDATE SKIP LOCKED), ` : ''}k AS MATERIALIZED (SELECT ${lists === IN_DATABASE ? "pg_try_advisory_xact_lock_shared('people_policy'::regclass::oid::bigint)" : 'true'} AS got), look AS MATERIALIZED (
        SELECT ${ALONE} AS alone, ${TO} AS reply_to, k.got,
          ARRAY(SELECT q.channel_id FROM quiet_channels q WHERE q.bot_id = g.bot_id AND q.surface = '${service}' ORDER BY q.channel_id COLLATE "C") AS silent,
          (SELECT n.known FROM quiet_new n WHERE n.bot_id = g.bot_id AND n.surface = '${service}') AS known
        FROM k CROSS JOIN relay_grants g
          JOIN bots b ON b.id = g.bot_id AND b.user_id = g.user_id AND b.deleted_at IS NULL
          JOIN users u ON u.id = g.user_id AND u.deleting_at IS NULL
          JOIN bot_connections bc ON bc.bot_id = g.bot_id AND bc.connection_id = g.connection_id AND bc.user_id = g.user_id AND bc.access_gen = g.access_gen
          JOIN connections c ON c.id = g.connection_id AND c.user_id = g.user_id AND c.status = 'active' AND c.taken_off_at IS NULL
            AND c.secret_ref IS NOT DISTINCT FROM g.secret_ref AND c.url = g.url AND c.conn_gen = g.conn_gen
          JOIN ${APPS[service]} app ON app.bot_id = g.bot_id AND app.user_id = g.user_id AND app.version = $3 AND app.status = 'ok'
        WHERE g.token_hash = $1 AND g.user_id = $2 AND g.revoked_at IS NULL AND g.expires_at > now() AND ${GOING}
          AND ${take ? `EXISTS (SELECT 1 FROM mine a WHERE a.grant_id = g.id AND ${RECIPIENT('a')} AND (a.status = 'approved' OR alone_goes(a.alone_id, a.grant_id, a.run_id, a.user_id, a.bot_id, a.connection_id, a.expires_at)))`
    : `($4::uuid IS NULL OR EXISTS (SELECT 1 FROM tool_approvals a WHERE a.id = $4 AND a.grant_id = g.id AND a.status = 'consumed' AND a.outcome IS NULL
            AND a.dispatched_at IS NOT NULL AND a.expires_at > now() AND ${unaskedOr('a', RECIPIENT('a'))}))`}
          AND CASE WHEN k.got THEN true${listedSql('g.user_id', 5, lists)} ELSE true END)${take ? `, sent AS (UPDATE tool_approvals a SET dispatched_at = now(), status = 'consumed', unasked = a.status = 'pending', decided_at = coalesce(a.decided_at, now()), consumed_at = now()
          WHERE a.id = $4 AND EXISTS (SELECT 1 FROM look WHERE look.got) RETURNING 1)
        SELECT look.*, EXISTS (SELECT 1 FROM sent) AS sent, NOT EXISTS (SELECT 1 FROM mine) AND EXISTS (SELECT 1 FROM tool_approvals a WHERE a.id = $4 AND ${WAITS}) AS held FROM (SELECT 1) one LEFT JOIN look ON true`
    : ' SELECT * FROM look'}`;
      let r;
      for (const end = Date.now() + HELD_MS; ;) {
        ({ rows: [r] } = await db.query(query, [hash(token), userId, gen, approval, ...listParams(lists)]));
        if (!take) break;
        if (!r.held || Date.now() > end) { if (!r.sent && r.got !== false) return null; break; }
        await new Promise((resolve) => { setTimeout(resolve, 20); });
      }
      if (r && r.got !== true) return { busy: true };
      return r ? { alone: r.alone === true, to: r.reply_to, silent: r.silent, known: r.known } : null;
    },

    /**
     * The very last look before "Near me" asks a service: where the owner is, and whether that may go out, in one statement that waits for nothing (as goes). So a stop, a tool
     * taken away, an answer others would read or a place that was deleted can't come between the two. Begun by its owner's own word, as ownWord.
     * @returns {Promise<{ alone: boolean, mail: boolean, spot: { lat: number, lon: number }|null, age: number|null }|{ busy: true }|null>} mail: it can know something of their mail; age: of the place, in minutes; busy: the lists of people are being changed
     */
    async near(token) {
      if (typeof token !== 'string' || !TOKEN.test(token)) return null;
      const { rows: [r] } = await db.query(`WITH k AS MATERIALIZED (SELECT ${lists === IN_DATABASE ? "pg_try_advisory_xact_lock_shared('people_policy'::regclass::oid::bigint)" : 'true'} AS got)
        SELECT k.got, ${ALONE} AS alone, w.lat, w.lon, floor(extract(epoch FROM now() - w.shared_at) / 60)::int AS age, ${readsMailSql({ userId: 'g.user_id', botId: 'g.bot_id', runId: 'g.run_id' })} OR ${knowsMailSql({ userId: 'g.user_id', botId: 'g.bot_id' })} AS mail
        FROM k CROSS JOIN relay_grants g
          JOIN runs own ON own.id = g.run_id AND own.trigger_kind IN ('message', 'schedule') AND own.handed_from IS NULL
          JOIN bots b ON b.id = g.bot_id AND b.user_id = g.user_id AND b.deleted_at IS NULL
          JOIN users u ON u.id = g.user_id AND u.deleting_at IS NULL
          JOIN bot_connections bc ON bc.bot_id = g.bot_id AND bc.connection_id = g.connection_id AND bc.user_id = g.user_id AND bc.access_gen = g.access_gen
          JOIN connections c ON c.id = g.connection_id AND c.user_id = g.user_id AND c.status = 'active' AND c.taken_off_at IS NULL
            AND c.secret_ref IS NOT DISTINCT FROM g.secret_ref AND c.url = g.url AND c.conn_gen = g.conn_gen
          LEFT JOIN where_i_am w ON w.user_id = g.user_id AND ${whereStill('w')}
        WHERE g.token_hash = $1 AND g.revoked_at IS NULL AND g.expires_at > now() AND ${GOING}
          AND CASE WHEN k.got THEN true${listedSql('g.user_id', 2, lists)} ELSE true END`, [hash(token), ...listParams(lists)]);
      if (!r) return null;
      return r.got === true ? { alone: r.alone === true, mail: r.mail !== false, spot: r.lat === null ? null : { lat: r.lat, lon: r.lon }, age: r.age } : { busy: true };
    },

    /** Can this bot have words of the person's mail (readsMailSql)? Then the owner is asked before the bot opens a page (relay.js). */
    async readsMail({ userId, botId, runId }) {
      const { rows: [r] } = await db.query(`SELECT ${readsMailSql({ botId: '$1::uuid', userId: '$2::uuid', runId: '$3::uuid' })} AS yes`, [botId, userId, runId]);
      return r.yes === true;
    },

    /** Did this run begin with its owner's own message, or a schedule of theirs? Not with mail, news, a link, a rule, another bot or somebody else. The kinds are listed, so a new one counts as no. */
    async ownWord({ userId, botId, runId }) {
      if (!runId) return false;
      const { rows } = await db.query("SELECT 1 FROM runs WHERE id = $1 AND user_id = $2 AND bot_id = $3 AND trigger_kind IN ('message', 'schedule') AND handed_from IS NULL", [runId, userId, botId]);
      return rows.length === 1;
    },

    /** Of these grants, the ones that would still pass check: for the relay to let go of sessions whose run has ended. */
    async liveIds(ids) {
      if (!ids.length) return [];
      const { rows } = await db.query(`SELECT g.id, g.user_id FROM relay_grants g
          JOIN bots b ON b.id = g.bot_id AND b.user_id = g.user_id AND b.deleted_at IS NULL
          JOIN users u ON u.id = g.user_id AND u.deleting_at IS NULL
          JOIN bot_connections bc ON bc.bot_id = g.bot_id AND bc.connection_id = g.connection_id AND bc.user_id = g.user_id AND bc.access_gen = g.access_gen
          JOIN connections c ON c.id = g.connection_id AND c.user_id = g.user_id AND c.status = 'active' AND c.taken_off_at IS NULL
            AND c.secret_ref IS NOT DISTINCT FROM g.secret_ref AND c.url = g.url AND c.conn_gen = g.conn_gen
        WHERE g.id = ANY($1::uuid[]) AND g.revoked_at IS NULL AND g.expires_at > now() AND ${GOING}`, [ids]);
      const who = new Map();
      const out = [];
      for (const r of rows) {
        if (!who.has(r.user_id)) who.set(r.user_id, await eligible(r.user_id));
        if (who.get(r.user_id)) out.push(r.id);
      }
      return out;
    },
    /**
     * May our own session at the tool still be closed with the person's credential? Separate from the grant (a run that has ended
     * has no live grant, and its session should still be let go), but only for the exact connection as it was when the session
     * was opened: same owner, same bot access generation, same credentials and address, still active, owner not leaving.
     * After anything else the session is simply forgotten here and nothing is sent.
     */
    async canClose({ userId, botId, accessGen, connection }) {
      if (!connection?.id || !userId || !botId) return false;
      const { rows } = await db.query(`SELECT 1 FROM connections c
          JOIN users u ON u.id = c.user_id AND u.deleting_at IS NULL
          JOIN bots b ON b.id = $2 AND b.user_id = c.user_id AND b.deleted_at IS NULL
          JOIN bot_connections bc ON bc.bot_id = b.id AND bc.connection_id = c.id AND bc.user_id = c.user_id AND bc.access_gen = $3
        WHERE c.id = $4 AND c.user_id = $1 AND c.status = 'active' AND c.taken_off_at IS NULL AND c.conn_gen = $5
          AND c.secret_ref IS NOT DISTINCT FROM $6 AND c.url = $7${listedSql('c.user_id', 8, lists)}`, [userId, botId, accessGen, connection.id, connection.conn_gen, connection.secret_ref, connection.url, ...listParams(lists)]);
      return rows.length > 0 && (lists.length > 0 || await eligible(userId)); // with the lists, the identities were looked at in that same statement
    },
    /** claimId: only those made under that claim. A worker that lost the run must not end what the next one was given. */
    async revokeRun(runId, claimId = null) { await db.query('UPDATE relay_grants SET revoked_at = now() WHERE run_id = $1 AND ($2::uuid IS NULL OR claim_id = $2) AND revoked_at IS NULL', [runId, claimId]); },
    async revokeGuest(guestId, claimId) { await db.query('UPDATE relay_grants SET revoked_at = now() WHERE guest_id = $1 AND claim_id = $2 AND revoked_at IS NULL', [guestId, claimId]); },
    /** What run_waited_ms counts for a run, for one message from somebody else: how long it has waited for its owner's answers, ms. */
    async guestWaitedMs(guestId, claimId) {
      const { rows: [r] } = await db.query(`SELECT COALESCE(SUM(GREATEST(0, EXTRACT(EPOCH FROM (LEAST(COALESCE(a.wait_ended_at, now()), a.expires_at) - a.card_sent_at)) * 1000)), 0)::float8 AS ms
        FROM tool_approvals a JOIN relay_grants g ON g.id = a.grant_id AND g.claim_id = $2 WHERE a.guest_id = $1 AND a.card_sent_at IS NOT NULL`, [guestId, claimId]);
      return r.ms;
    },
    /** Grants of what is over, was put back or lost its claim already fail every check; this only marks them. */
    async endDead() { await db.query(`UPDATE relay_grants g SET revoked_at = now() WHERE g.revoked_at IS NULL AND NOT ${GOING}`); },
    /** Old rows go. */
    async sweep() { await db.query("DELETE FROM relay_grants WHERE expires_at < now() - interval '1 day' OR revoked_at < now() - interval '1 day'"); },
  };
}
