// Making and changing a rule on a bot's page. It is the same rule as one asked for in the chat (packages/triggers/src/rules.js): fixed fields, checked by the same code, which
// archie matches and carries out by itself. Here nothing is read by Claude at all: what was chosen is what is saved.
import { createTriggerStore, ruleKey, ruleSpec, RULES_PER_BOT } from '@archie/triggers';
import { Refused } from './onboarding.js';

const isId = (s) => typeof s === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(s);

/**
 * @param {object} o
 * @param {object} o.db
 * @param {boolean} [o.passes]   can a bot be kept from its tools, notes and the web here while it reads what it was passed? Without that no rule passes anything on
 */
export function createOwnRules({ db, passes = false }) {
  /**
   * What a rule says never changes (0079_rules): a new one takes the place of the old one, both or neither. So nothing that fitted the old one is ever done
   * by the new one, and what still waits by the old one is called off, as when it is deleted. What the old one has done counts for it (first_id).
   * old: the id of that one, and enabled: whether it was on when its owner said yes to this; undefined: none, this one comes on top.
   */
  async function save(userId, old, { botId, pass, on, app, who, words, about, do: act, reply, later, job }, { claim } = {}) {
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
      // Held, all of them: none is turned on or off or goes off in between. By its id it is exactly the one that was on the page, as each change gives a new one.
      const { rows: all } = await tx.query("SELECT id, spec, spec = $2::jsonb AS same, coalesce(first_id, id) AS first, enabled, created_at::text AS since FROM triggers WHERE bot_id = $1 AND kind = 'rule' ORDER BY id FOR UPDATE", [botId, JSON.stringify(spec)]);
      const was = all.find((t) => t.id === old?.id);
      if (old !== undefined && !was) throw new Refused('rule_gone');
      if (was && was.enabled !== old.enabled) throw new Refused('rule_turned'); // its owner was told that it stays off, say
      const has = all.filter((t) => t !== was);
      if (has.some((t) => ruleKey(t.spec) === ruleKey(spec))) throw new Refused('same_rule'); // also when the answer to the first try got lost: everything would come twice
      if (has.length >= RULES_PER_BOT) throw new Refused('too_many_rules');
      if (was?.same) return was.id;
      if (was) {
        // Its runs lose its id as it goes. Those from before 0095 don't say yet whose they are, and the hour's limit counts them.
        await tx.query(`UPDATE runs SET event = coalesce(event, '{}') || jsonb_build_object('first', $2::text)
          WHERE user_id = $3 AND trigger_kind = 'rule' AND trigger_id = $1 AND created_at > now() - interval '1 hour' AND NOT coalesce(event ? 'first', false)`, [was.id, was.first, userId]);
        await createTriggerStore(tx).remove(userId, 'rule', was.id);
      }
      // All of the above may have waited. A sign-out waits for this, but time doesn't: by the clock, not by when this began.
      const { rows: [made] } = await tx.query(`INSERT INTO triggers (bot_id, kind, spec, enabled, created_at, first_id) SELECT $1, 'rule', $2::jsonb, $4, coalesce($5::timestamptz, now()), $6 WHERE $3::timestamptz IS NULL OR $3::timestamptz > clock_timestamp()
        RETURNING id`, [botId, JSON.stringify(spec), session ? new Date(session.expiresAt) : null, was?.enabled ?? true, was?.since ?? null, was?.first ?? null]);
      if (!made) throw new Refused('signed_out');
      return made.id;
    });
  }
  return {
    /**
     * Saves one, on from the next message on. pass: the id of the bot it goes to; its name is the one that is saved for it. Throws a TriggerError with what is
     * wrong with a text, or Refused: bad_request, no_such_bot, no_home, rule_app, rule_slack, rule_discord, pass_not_here, pass_off, pass_which, pass_home, too_many_rules, same_rule.
     */
    make: (userId, rule, o) => save(userId, undefined, rule, o),
    /** Puts it in the place of the one with this id, on or off as that one is, and as far up the list. Gives its new id. enabled: whether that one is on, as its owner sees it.
     * As make, or rule_gone: that one was changed or deleted in the meantime, or rule_turned: it was turned on or off. */
    async change(userId, { id, enabled, ...rule }, o) {
      if (typeof enabled !== 'boolean') throw new Refused('bad_request');
      if (!isId(id)) throw new Refused('rule_gone');
      return save(userId, { id, enabled }, rule, o);
    },
  };
}
