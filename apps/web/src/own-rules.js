// Making a rule on a bot's page. It is the same rule as one asked for in the chat (packages/triggers/src/rules.js): fixed fields, checked by the same code, which
// archie matches and carries out by itself. Here nothing is read by Claude at all: what was chosen is what is saved.
import { ruleKey, ruleSpec, RULES_PER_BOT } from '@archie/triggers';
import { Refused } from './onboarding.js';

const isId = (s) => typeof s === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(s);

/**
 * @param {object} o
 * @param {object} o.db
 * @param {boolean} [o.passes]   can a bot be kept from its tools, notes and the web here while it reads what it was passed? Without that no rule passes anything on
 */
export function createOwnRules({ db, passes = false }) {
  return {
    /**
     * Saves one, on from the next message on. pass: the id of the bot it goes to; its name is the one that is saved for it. Throws a TriggerError with what is
     * wrong with a text, or Refused: bad_request, no_such_bot, no_home, rule_app, rule_slack, rule_discord, pass_not_here, pass_off, pass_which, pass_home, too_many_rules, same_rule.
     */
    async make(userId, { botId, pass, on, app, who, words, about, do: act, reply, later, job }, { claim } = {}) {
      if (!isId(botId)) throw new Refused('no_such_bot');
      if ((act === 'pass') !== (pass !== undefined)) throw new Refused('bad_request');
      if (act === 'pass' && (!isId(pass) || pass === botId)) throw new Refused('pass_which');
      return db.transaction(async (tx) => {
        // In the order everything else takes them, so that none of it ever waits for the other: who is let in (unlinking an account takes that lock alone, and
        // then the owner), the owner, as the card in the chat does (two at once then each count the other, wherever they are made), the session, the apps, the bots.
        await tx.query("SELECT pg_advisory_xact_lock_shared('people_policy'::regclass::oid::bigint)");
        await tx.query('SELECT 1 FROM users WHERE id = $1 AND deleting_at IS NULL FOR NO KEY UPDATE', [userId]);
        const session = await claim?.(tx);
        // An app that works stays as it is until this is saved: also whether it is let into channels.
        for (const service of ['slack', 'discord']) await tx.query('SELECT bot_own_app_hold($1, $2, $3)', [userId, botId, service]);
        // Held until this is saved: whether it may hand work on, and that neither is being deleted.
        const { rows } = await tx.query(`SELECT id, coalesce(nullif(display_name, ''), name) AS name, hands_off, home_channel IS NOT NULL AS home,
            home_channel->>'externalUserId' IS NOT NULL AND home_channel->>'channelId' IS NULL AS private
          FROM bots WHERE id = ANY($1::uuid[]) AND user_id = $2 AND deleted_at IS NULL AND ready_at IS NOT NULL ORDER BY id FOR SHARE`, [[botId, ...(act === 'pass' ? [pass] : [])], userId]);
        const bot = rows.find((b) => b.id === botId);
        if (!bot) throw new Refused('no_such_bot');
        if (!bot.home) throw new Refused('no_home');
        // The same as is asked when it goes off (rule_fire): an app of its own that is let into channels.
        const { rows: [hears] } = await tx.query(`SELECT EXISTS (SELECT 1 FROM bot_slack_apps WHERE bot_id = $1 AND user_id = $2 AND status = 'ok' AND channels) AS slack,
          EXISTS (SELECT 1 FROM bot_discord_apps WHERE bot_id = $1 AND user_id = $2 AND status = 'ok') AS discord`, [botId, userId]);
        if (!hears.slack && !hears.discord) throw new Refused('rule_app');
        if (on === 'channel' && ['slack', 'discord'].includes(app) && !hears[app]) throw new Refused(`rule_${app}`);
        const to = act === 'pass' ? rows.find((b) => b.id === pass) : undefined;
        if (act === 'pass') {
          if (!passes) throw new Refused('pass_not_here');
          if (!bot.hands_off) throw new Refused('pass_off'); // never turned on by a rule: that switch is also for what the bot hands over by itself
          if (!to) throw new Refused('pass_which');
          if (!to.private) throw new Refused('pass_home');
        }
        const spec = ruleSpec({ on, app, who, words, about, do: act, reply, later, job, bot: to && { id: to.id, name: to.name } });
        const { rows: has } = await tx.query("SELECT spec FROM triggers WHERE bot_id = $1 AND kind = 'rule'", [botId]);
        if (has.some((t) => ruleKey(t.spec) === ruleKey(spec))) throw new Refused('same_rule'); // also when the answer to the first try got lost: everything would come twice
        if (has.length >= RULES_PER_BOT) throw new Refused('too_many_rules');
        // All of the above may have waited. A sign-out waits for this, but time doesn't: by the clock, not by when this began.
        const { rows: [made] } = await tx.query(`INSERT INTO triggers (bot_id, kind, spec) SELECT $1, 'rule', $2::jsonb WHERE $3::timestamptz IS NULL OR $3::timestamptz > clock_timestamp()
          RETURNING id`, [botId, JSON.stringify(spec), session ? new Date(session.expiresAt) : null]);
        if (!made) throw new Refused('signed_out');
        return made.id;
      });
    },
  };
}
