// A bot's own Discord or Slack app, for what it does there itself (packages/connectors/src/relay/platform.js). Always that bot's own: the shared archie is never looked at.
import { tokenName } from '@archie/discord';
import { ownTokenName, unpackTokens } from '@archie/slack';
import { appFence } from './discord-apps.js';

// Per service: where its apps are, the name of the secret in the vault, and the token in it that acts.
const KINDS = Object.freeze({
  discord: { table: 'bot_discord_apps', team: '', ref: tokenName, token: (secret) => secret },
  slack: { table: 'bot_slack_apps', team: ', a.team_id', ref: ownTokenName, token: (secret) => unpackTokens(secret)?.botToken ?? null },
});

/** @param {{ db: { query: Function }, vault: { get: (name: string) => Promise<string|null> } }} o   vault: the one for own apps */
export const platformApps = ({ db, vault }) => async (service, { userId, botId }) => {
  const kind = KINDS[service];
  const { rows: [app] } = await db.query(`SELECT a.app_id, a.bot_user_id, a.version${kind.team} FROM ${kind.table} a JOIN bots b ON b.id = a.bot_id AND b.user_id = a.user_id AND b.deleted_at IS NULL
    WHERE a.bot_id = $1 AND a.user_id = $2 AND a.status = 'ok'`, [botId, userId]);
  if (!app) return null;
  return {
    appId: app.app_id,
    ...(app.team_id ? { teamId: app.team_id } : {}),
    botUserId: app.bot_user_id,
    gen: app.version,
    fence: appFence(db, { surface: service, botId, gen: app.version }),
    silent: async () => (await db.query(`SELECT ARRAY(SELECT channel_id FROM quiet_channels WHERE bot_id = $1 AND surface = $2 ORDER BY channel_id COLLATE "C") AS silent,
      (SELECT known FROM quiet_new WHERE bot_id = $1 AND surface = $2) AS known`, [botId, service])).rows[0],
    // The same, and that the app, the bot and its owner are still as they were, all in one look: for right before a request. null: they aren't.
    goes: async () => (await db.query(`SELECT ARRAY(SELECT q.channel_id FROM quiet_channels q WHERE q.bot_id = a.bot_id AND q.surface = $3 ORDER BY q.channel_id COLLATE "C") AS silent,
      (SELECT n.known FROM quiet_new n WHERE n.bot_id = a.bot_id AND n.surface = $3) AS known
      FROM ${kind.table} a JOIN bots b ON b.id = a.bot_id AND b.user_id = a.user_id AND b.deleted_at IS NULL JOIN users u ON u.id = a.user_id AND u.deleting_at IS NULL
      WHERE a.bot_id = $1 AND a.user_id = $2 AND a.version = $4 AND a.status = 'ok'`, [botId, userId, service, app.version])).rows[0] ?? null,
    // Read each time, and kept nowhere.
    token: async () => { const secret = await vault.get(kind.ref({ userId, botId, appId: app.app_id, gen: app.version })).catch(() => null); return secret ? kind.token(secret) : null; },
  };
};
