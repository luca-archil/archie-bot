// A bot's own Slack app: its owner makes the app in Slack from a filled-in link and pastes its two tokens here. They are one
// secret in the same vault as the Discord ones, saved and deleted the same way (discord-apps.js). Nothing here returns or logs one.
import { dbError } from '@archie/db';
import { OWN_SCOPES, ownAppLink, packTokens } from '@archie/slack';
import { chooseLevel, createAppSaver, isInstallation } from './discord-apps.js';
import { Refused } from './onboarding.js';

const CODES = ['bad_bot_token', 'bad_app_token', 'missing_scope', 'other_app'];

/** What the owner can let it do in channels. Each is off until switched on, and has its own routine that checks whose bot it is. */
const PERMISSIONS = {
  channels: 'SELECT slack_app_channels($1, $2, $3, $4) AS n', // it answers the owner there too
  guests: 'SELECT slack_app_guests($1, $2, $3, $4) AS n', // and others, with replies only (packages/db/src/guests.js); needs channels
  joins: 'SELECT slack_app_joins($1, $2, $3, $4) AS n', // and it joins in on its own there (packages/db/src/joins.js); needs channels
};

/**
 * @param {object} o
 * @param {object} o.db
 * @param {object|null} o.vault   the vault for own apps; null: not available here
 * @param {boolean} [o.attach]   whether own apps are on
 * @param {(tokens: { botToken: string, appToken: string }) => Promise<{ appId: string, teamId: string, botUserId: string, name: string }>} o.inspect
 * @param {{ appIds?: string[] }} [o.reserved]   the shared archie app: nobody's own app may be it
 * @param {(userId?: string) => Promise<void>} o.sweep   deletes what no app points at any more, of both services (createDiscordApps)
 */
export function createSlackApps({ db, vault, attach = true, inspect, reserved = {}, sweep, log = () => {} }) {
  const save = createAppSaver({ db, vault, sweep, log });
  const botRow = async (userId, name) => {
    const { rows: [bot] } = await db.query('SELECT b.id, coalesce(b.display_name, b.name) AS shown, coalesce((SELECT c.n FROM slack_unlinks c WHERE c.bot_id = b.id), 0) AS unlinks FROM bots b WHERE b.user_id = $1 AND b.name = $2 AND b.deleted_at IS NULL', [userId, String(name)]);
    if (!bot) throw new Refused('no_such_bot');
    return bot;
  };
  const open = () => { if (!vault || !attach) throw new Refused('slack_off'); };
  return {
    /** Slack's page for a new app, filled in for this bot. */
    async link(userId, botName) {
      open();
      return ownAppLink({ name: (await botRow(userId, botName)).shown });
    },
    /** Give a bot its own app, or new tokens for it. @returns {Promise<{ appName: string }>} */
    async set(userId, botName, { botToken, appToken }, { claim } = {}) {
      open();
      // Read before anything else: an unlink from here on ends this save, however far it has got.
      const { id: botId, unlinks } = await botRow(userId, botName);
      const tokens = { botToken: String(botToken ?? '').trim(), appToken: String(appToken ?? '').trim() };
      let app;
      try { app = await inspect(tokens); } catch (err) {
        const code = err.refused && CODES.includes(err.code) ? err.code : null;
        log('slack tokens refused', { error: code ?? 'unreachable', ...(code === 'missing_scope' ? { missing: (err.missing ?? []).filter((s) => OWN_SCOPES.includes(s)).join(' ') } : {}) });
        throw new Refused(code ? `slack_${code}` : 'slack_unreachable');
      }
      if (reserved.appIds?.includes(app.appId)) throw new Refused('slack_reserved_app');
      await claim?.(); // Slack was waited for
      // Only there can the bot tell who its owner is. The database asks again when it switches the app on.
      const { rows: linked } = await db.query("SELECT 1 FROM identities WHERE user_id = $1 AND surface = 'slack' AND workspace_id = $2", [userId, app.teamId]);
      if (!linked.length) throw new Refused('slack_other_workspace');
      const name = app.name.trim() || 'Slack app';
      try {
        await save(userId, packTokens(tokens), {
          claim,
          reserve: () => db.query('SELECT gen, ref FROM slack_secret_reserve($1, $2, $3, $4)', [userId, botId, app.appId, unlinks]),
          attach: (tx, gen) => tx.query('SELECT slack_app_attach($1, $2, $3, $4, $5, $6, $7) AS n', [botId, userId, app.appId, app.teamId, app.botUserId, name, gen]),
        });
      } catch (err) { throw err.code === 'app_taken' ? new Refused('slack_app_taken') : err; }
      return { appName: name };
    },
    /** The owner switches one of PERMISSIONS on or off, for the installation their page showed (as permit() of discord-apps.js). */
    async permit(userId, { id, version }, permission, on) {
      if (!Object.hasOwn(PERMISSIONS, permission)) throw new Refused('no_such_permission');
      if (!isInstallation(id, version)) throw new Refused('changed');
      const { rows: [{ n }] } = await db.query(PERMISSIONS[permission], [userId, id, version, on === true]);
      if (!n) throw new Refused('changed');
    },
    level: (userId, card, permission, level) => chooseLevel(db, 'slack_app_level', userId, card, permission, level),
    /** Back to the shared archie. Its connection closes at once, and its tokens are deleted. */
    async remove(userId, botName) {
      await db.query('SELECT slack_bot_unlink($1, $2)', [userId, (await botRow(userId, botName)).id]);
      await sweep(userId).catch((err) => { log('own app token sweep failed', dbError(err)); throw err; });
    },
    /** For a bot that is gone as well. Only unlinks (the worker has no right to write the vault): sweep() finishes it. */
    async disable(userId, botId) { await db.query('SELECT slack_bot_unlink($1, $2)', [userId, botId]); },
  };
}
