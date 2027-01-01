// A bot's rules, for what is written to it in a channel through its own app. Whether one holds is worked out here from its saved fields, without any
// model (what a message is about, if the rule goes by that, is judged later: apps/worker/src/rule-about.js), and the database takes each message once for each rule (packages/db/src/rules.js). A rule lets nobody in: whoever sets one off gets no answer.
import { dbError } from '@archie/db';
import { ruleHearsAll, ruleHolds } from '@archie/triggers';

export function createRules({ db, log }) {
  return {
    /** Has it any that somebody else could set off? Asked for each message, so a new one counts from the next message on. */
    any: async (botId) => (await db.query("SELECT 1 FROM triggers WHERE bot_id = $1 AND kind = 'rule' AND enabled LIMIT 1", [botId])).rows.length > 0,
    /**
     * m: what the bot's own app heard, from its owner or from somebody else. Throws when one couldn't be looked at, after trying the others: it may be
     * run again for the same message, and those that were carried out aren't again.
     */
    async run(row, m) {
      const overheard = m.kind === 'overheard'; // not to the bot: only for rules on every message
      if (m.private || !m.react?.channelId || !m.react.messageId) return;
      const own = !m.guest;
      const { rows } = await db.query("SELECT id, spec FROM triggers WHERE bot_id = $1 AND kind = 'rule' AND enabled ORDER BY created_at, id", [row.bot_id]);
      const to = { surface: m.surface, workspaceId: m.workspaceId, channelId: m.channelId, threadId: m.threadId, via: m.via, botId: m.botId, userId: m.userId, gen: m.gen, react: m.react };
      let failed = null;
      for (const { id, spec } of rows) {
        try {
          const text = ruleHearsAll(spec) ? m.whole ?? m.text : m.text;
          if (!ruleHolds(spec, { text, own, surface: m.surface, overheard, shared: m.shared === true })) continue;
          const { rows: [{ came }] } = await db.query('SELECT rule_fire($1, $2, $3, $4, $5, $6, $7) AS came',
            [id, m.surface, row.version, `${m.surface}:${m.react.channelId}:${m.react.messageId}`, JSON.stringify(to), text ?? '', own]);
          if (came === 'held') log('rule held back', { rule: id });
        } catch (err) { failed ??= err; log('rule not carried out', { rule: id, ...dbError(err) }); }
      }
      if (failed) throw failed;
    },
  };
}
