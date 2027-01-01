// Replies of a bot with its own Discord or Slack app go out through that app: its token is read from the vault, and the surface is
// REST only (it never listens; the gateway does that). Found by the `via` of a place to answer, <service>:<app id>, and kept
// until the token changes. A removed or broken app has no surface, and nothing is sent through the shared bot instead.
// Nor has a channel the bot is silent in: what goes to a channel has a surface of its own, which asks that again before every request.
import { botIdentity } from '@archie/core';
import { createDiscord, tokenName } from '@archie/discord';
import { createSlack, ownTokenName, unpackTokens } from '@archie/slack';
import { stillHeard, stillTheirs } from '@archie/db';
import { appChannels, appFence } from '@archie/web';

// Per service: where its apps are, the name of its secret in the vault, and what that secret and the row are to the adapter.
const KINDS = {
  discord: { table: 'bot_discord_apps', ref: tokenName, options: (botToken) => ({ botToken }) },
  slack: { table: 'bot_slack_apps', ref: ownTokenName, options: (secret, row) => { const t = unpackTokens(secret); return t && { botToken: t.botToken, teamId: row.team_id }; } },
};

const MAX_PLACES = 200; // channels of one app that are kept

/**
 * @param {object} o
 * @param {object} o.db
 * @param {{ get: (name: string) => Promise<string|null> }|null} o.vault   the vault for own apps
 * @param {Record<string, object>} o.surfaces   the worker's: the shared ones, and <service>:<app id> as they are needed
 * @param {string} [o.origin]   where bots' pictures are served
 * @param {(event: string, fields?: object) => void} [o.log]
 * @param {typeof createDiscord} [o.make]
 * @param {typeof createSlack} [o.makeSlack]
 * @returns {(to: { surface: string, via?: string }) => Promise<object|undefined>}   the surface that answers there
 */
export function ownSurfaces({ db, vault, surfaces, origin, log = () => {}, make = createDiscord, makeSlack = createSlack, fetch }) {
  const made = new Map(); // via -> { version, make, places }: the generation it was made for, how another is made, and those for one channel each
  const makers = { discord: make, slack: makeSlack };
  return async (to) => {
    const via = to?.via;
    if (!via) return surfaces[to?.surface];
    const service = String(via).split(':')[0];
    if (!Object.hasOwn(KINDS, service)) return undefined;
    const kind = KINDS[service];
    // The place to answer names its owner, bot, app and generation: all four must still be the current ones.
    const { rows } = await db.query(
      `SELECT a.*, quiet_there($5::jsonb) AS quiet FROM ${kind.table} a JOIN bots b ON b.id = a.bot_id
       WHERE '${service}:' || a.app_id = $1 AND a.status = 'ok' AND b.deleted_at IS NULL AND a.bot_id::text = $2 AND a.user_id::text = $3 AND a.version = $4`,
      [via, String(to.botId), String(to.userId), Number(to.gen), JSON.stringify({ surface: service, botId: to.botId, channelId: to.channelId, threadId: to.threadId, private: to.private })]);
    const row = rows[0];
    if (!row) { if (made.has(via)) { delete surfaces[via]; made.delete(via); } return undefined; }
    if (row.quiet) return undefined;
    const inChannel = to.channelId && to.private !== true && !(service === 'slack' ? to.channelId.startsWith('D') : to.channelId === to.threadId);
    const there = () => {
      const { make: makeOne, places } = made.get(via);
      if (!inChannel) return surfaces[via];
      if (!places.has(to.channelId)) {
        if (places.size >= MAX_PLACES) places.clear();
        places.set(to.channelId, makeOne({ channelId: to.channelId }));
      }
      return places.get(to.channelId);
    };
    if (surfaces[via] && made.get(via)?.version === row.version) return there();
    const secret = await vault?.get(kind.ref({ userId: row.user_id, botId: row.bot_id, appId: row.app_id, gen: row.version })).catch(() => null);
    const options = secret ? kind.options(secret, row) : null;
    if (!options) { delete surfaces[via]; made.delete(via); log(`no token for a ${service} app`, { bot: row.bot_id }); return undefined; }
    const makeOne = (at = null) => makers[service]({
      appId: row.app_id, ...options, log, fetch,
      own: { botId: row.bot_id, userId: row.user_id, gen: row.version, botUserId: row.bot_user_id, fence: appFence(db, { surface: service, botId: row.bot_id, gen: row.version, at }),
        // For what isn't an answer to its owner (guests.js, joins.js), which names no bot. Asked each time: the picture may change.
        ...(service === 'slack' ? { face: async () => { const [bot] = (await db.query('SELECT name, avatar_id AS "avatarId" FROM bots WHERE id = $1 AND deleted_at IS NULL', [row.bot_id])).rows; return bot && botIdentity(bot, origin); },
          channels: appChannels(db, { botId: row.bot_id, gen: row.version }), hears: async (id) => (await db.query("SELECT 1 FROM identities WHERE user_id = $1 AND surface = 'slack' AND workspace_id = $2 AND external_user_id = $3", [row.user_id, row.team_id, id])).rows.length > 0 } : {}) },
    });
    surfaces[via] = makeOne();
    made.set(via, { version: row.version, make: makeOne, places: new Map() });
    return there();
  };
}

/**
 * The last look at where a message that set off a rule was written, in one statement, so that no answer gets old while another is waited for: before anything of it is told or
 * answered there, and before Claude gets it. The app it came in by is that of the bot with the rule, also once it was passed on to another one (packages/db/src/rule-pass.js).
 * to: where it was written. reader: the owner's account there that can read it, as the chat app just said. None where that doesn't matter.
 * @returns {Promise<{ stopping: boolean, off: boolean, handing: boolean, heard: boolean, reads: boolean }|null>}   stopping: its owner asked for it to be stopped. off: it is by a rule that was paused or deleted since. handing: the bot with the rule may still hand work over, and that wasn't off in between. heard: it
 *   still hears channels through the app it came in by. reads: that account is still theirs. null: the claim is over
 */
export async function sourceLook(db, { runId, claimId, to, reader = null }) {
  const { rows } = await db.query(`SELECT r.stop_asked_at IS NOT NULL AS stopping, r.trigger_kind = 'rule' AND r.wake_state IS NOT DISTINCT FROM 'cancelled' AS off,
      NOT r.handed_revoked AND EXISTS (SELECT 1 FROM bots b WHERE b.id = r.handed_path[1] AND b.user_id = r.user_id AND b.hands_off AND b.deleted_at IS NULL) AS handing,
      ${stillHeard('coalesce(r.handed_path[1], r.bot_id)', 'r.user_id', '$3::jsonb')} AND NOT quiet_there($3::jsonb) AS heard, ${stillTheirs('r.user_id', '$3::jsonb', '$4')} AS reads
    FROM runs r WHERE r.id = $1 AND r.claim_id = $2 AND r.status = 'running' AND r.lease_until > now()`, [runId, claimId, JSON.stringify(to), reader]);
  return rows[0] ?? null;
}
