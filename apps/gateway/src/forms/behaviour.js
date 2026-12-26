// /archie behaviour: a bot's switches, in Slack or Discord. The form is about the bot's app where it is opened, or else the one it has, since Discord shows
// five fields at most. Saved at once and all together, by a routine of the database that looks at whose bot it is itself (packages/db/src/bot-switches.js).
import { LEVELS } from '@archie/db';

export const APPS = Object.freeze({ slack: 'Slack', discord: 'Discord' });
const ID = /^behaviour:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}):(slack|discord|none):(\d{1,10}):([0-3]{2,5})$/;
const PLAN = 'It uses your Claude plan.';
const ONOFF = [{ id: 'off', label: 'Off' }, { id: 'on', label: 'On' }];
const levels = (of) => [ONOFF[0], ...Object.entries(LEVELS[of]).map(([id, l]) => ({ id, label: `${id[0].toUpperCase()}${id.slice(1)}: up to ${l.perBotHour} times an hour, ${l.perOwnerDay} a day` }))];
/** In the order of the form. in: only for the bot's own app there. needs: what its app needs for it, said once it is on. */
const FIELDS = [
  { id: 'channels', in: ['slack'], label: 'Answers you in channels', hint: 'When you mention it. Everyone in the channel can read its answers.', options: ONOFF },
  { id: 'guests', in: ['slack', 'discord'], label: 'Others can talk to it', hint: `They only get replies, but may get its instructions out of it. ${PLAN}`, options: levels('guests'),
    needs: { slack: 'For others to talk to it, its Slack app needs channels:read, and groups:read for private channels.' } },
  { id: 'joins', in: ['slack', 'discord'], label: 'Joins in on its own', hint: `It reads along where it is, and answers when it can help. ${PLAN}`, options: levels('joins'),
    needs: { slack: 'To join in, its Slack app may need more scopes: your settings page lists them (/archie connect).', discord: 'To join in, its Discord app needs Message Content Intent, on the Bot tab at discord.com/developers.' } },
  { id: 'read_channels', label: 'Reads other channels when asked', hint: 'Whoever asks only gets channels they can see themselves.', options: ONOFF },
  { id: 'web_search', label: 'Searches the web for others', hint: 'Only while others can talk to it.', options: ONOFF },
];
const fieldsOf = (app) => FIELDS.filter((f) => !f.in || f.in.includes(app));
const labelOf = (f, value) => f.options.find((o) => o.id === value).label;

const read = async (db, userId, botId) => (await db.query('SELECT bot_switches($1, $2) AS now', [userId, botId])).rows[0].now;
/** What each field says now. */
const values = (now, app) => Object.fromEntries(fieldsOf(app).map((f) => [f.id, f.in ? now[app][f.id] : now[f.id]]));

/** @returns {Promise<import('./index.js').Form | { none: true } | null>}   none: it has no app of its own in the one asked for (app) */
export async function behaviourForm({ db, userId, bot, app, here }) {
  const now = await read(db, userId, bot.id);
  if (!now) return null;
  if (app && !now[app]) return { none: true };
  const its = app ?? [here, ...Object.keys(APPS)].find((a) => now[a]) ?? 'none';
  const at = values(now, its);
  const fields = fieldsOf(its);
  return {
    id: `behaviour:${bot.id}:${its}:${now[its]?.gen ?? 0}:${fields.map((f) => f.options.findIndex((o) => o.id === at[f.id])).join('')}`,
    title: `${bot.name}${APPS[its] ? ` in ${APPS[its]}` : ''}`,
    fields: fields.map(({ id, label, hint, options }) => ({ id, label, hint, options, value: at[id], required: true })),
  };
}

/** @type {import('./index.js').FormKind} */
export default {
  handles: (id) => ID.test(id),
  async submit({ user, id, values: sent, bots }) {
    const [, botId, app, gen, shown] = ID.exec(id);
    const fields = fieldsOf(app);
    const bot = bots.find((b) => b.id === botId);
    if (!bot) return { answer: 'That bot isn\'t there any more. Nothing was changed.' };
    const was = {};
    const to = {};
    for (const [i, f] of fields.entries()) {
      was[f.id] = f.options[shown[i]]?.id;
      const value = sent[f.id] ?? was[f.id];
      if (shown.length !== fields.length || !was[f.id] || !f.options.some((o) => o.id === value)) return { answer: 'I can\'t read that form. Nothing was changed. Open it again.' };
      if (value !== was[f.id]) to[f.id] = value;
    }
    if (app === 'slack') {
      // In Slack the two others need channels: they turn it on, and go off with it.
      const on = ['guests', 'joins'].filter((name) => (to[name] ?? 'off') !== 'off');
      if (on.length && to.channels === 'off') {
        const error = 'It has to answer in channels for others to talk to it, or for it to join in.';
        return { errors: { channels: error }, answer: `Nothing was changed. ${error} Open the form again with /archie behaviour ${bot.name}.` };
      }
      if (on.length && was.channels === 'off') to.channels = 'on';
      if (to.channels === 'off') for (const name of ['guests', 'joins']) if (was[name] !== 'off') to[name] = 'off';
    }
    const changed = fields.filter((f) => to[f.id]);
    if (!changed.length) return { answer: 'Nothing was changed.' };
    const changes = changed.map((f) => ({ app: f.in ? app : null, gen: f.in ? Number(gen) : null, name: f.id, was: was[f.id], to: to[f.id] }));
    if (to.channels === 'off') changes.push(changes.shift()); // after the two that need it
    return { save: async (tx) => {
      const { rows: [{ came }] } = await tx.query('SELECT bot_switches_set($1, $2, $3) AS came', [user.id, botId, JSON.stringify(changes)]);
      if (came === 'gone') return { answer: 'That bot isn\'t there any more. Nothing was changed.' };
      if (came !== 'done') return { answer: `Something was changed somewhere else since you opened the form, so I changed nothing. Open it again with /archie behaviour ${bot.name}.` };
      const needs = changed.filter((f) => was[f.id] === 'off' && f.needs?.[app]).map((f) => f.needs[app]);
      return { answer: [`Saved for ${bot.name}${APPS[app] ? ` in ${APPS[app]}` : ''}:`, ...changed.map((f) => `• ${f.label}: ${labelOf(f, to[f.id])}`), ...needs].join('\n') };
    } };
  },
};
