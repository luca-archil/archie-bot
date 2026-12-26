// The form with a bot's tools: the ones its owner connected, and the ones that need no key and no sign-in, each on or off. Connecting any other
// takes a key or a sign-in, and those are never given in a chat: the form has one link to the private page for that.
import { createHash } from 'node:crypto';
import { MOST_TOOLS } from '@archie/db';

const ID = /^tools:([0-9a-f-]{36}):([\w-]{12})$/;
const MOST = 25; // options in one field, for Discord
const GONE = 'That bot or its tools aren\'t there any more. Nothing was changed.';

const listed = (words) => (words.length > 1 ? `${words.slice(0, -1).join(', ')} and ${words.at(-1)}` : words[0]);
const cut = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** What can be ticked for this bot. id: of the connection, or + and the name of one that isn't connected yet. @returns {Promise<{ options: object[], others: string[] } | null>} */
async function choices(db, userId, botId, tools) {
  const { rows: [{ found }] } = await db.query('SELECT bot_tools($1, $2) AS found', [userId, botId]);
  if (!found) return null;
  const usable = (t) => t.status === 'active' && !tools.offHere(t.host) && !(tools.relay && t.extra);
  const connected = found.filter(usable).map((t) => {
    const known = t.ready && tools.ready.find((r) => r.name === t.ready);
    return { id: t.id, label: known?.label ?? t.name, hint: known?.about ?? t.host, sends: known?.sends, on: t.on && tools.counts(t), gen: t.gen, access: t.access };
  });
  const taken = (r) => found.some((t) => t.host === new URL(r.url).hostname || t.name === r.name);
  const more = tools.ready.filter((r) => !taken(r)).map((r) => ({ id: `+${r.name}`, label: r.label, hint: r.about ?? new URL(r.url).hostname, sends: r.sends, on: false }));
  return { options: [...connected, ...more].slice(0, MOST), others: found.filter((t) => !usable(t) && t.status !== 'revoked').map((t) => t.name) };
}
/** Of what the form showed: another key for a tool, or a tool turned on or off anywhere else, makes it another form. */
const stamp = (options, tools) => createHash('sha256').update(JSON.stringify([tools.relay, options.map((o) => [o.id, o.gen, o.access, o.on])])).digest('base64url').slice(0, 12);

function note(options, others, tools) {
  const lookUps = options.filter((o) => o.sends);
  return [
    tools.relay && lookUps.length < options.length && 'archie contacts a tool that is on by itself, with your key or sign-in if it has one, to see what it offers. Each thing the bot then does with it waits for your Allow. That message shows the tool\'s whole address in your chat, so turn it on only if nothing in the address is secret.',
    lookUps.length && `archie looks these up itself, without asking you each time:\n${lookUps.map((o) => `${o.label}: ${o.sends}`).join('\n')}`,
    others.length && `Not shown, because they need something from you on your private page: ${others.join(', ')}.`,
  ].filter(Boolean).join('\n\n');
}

/** Without fields: there is nothing to choose from. @returns {Promise<import('./index.js').Form | null>} */
export async function toolsForm({ db, userId, bot, tools }) {
  const now = await choices(db, userId, bot.id, tools);
  if (!now) return null;
  const { options, others } = now;
  return {
    id: `tools:${bot.id}:${stamp(options, tools)}`, title: `Tools of ${bot.name}`, note: note(options, others, tools),
    fields: options.length ? [{ id: 'tools', label: 'Tools it can use', hint: 'Pick the ones it may use. Take one away to turn it off.', several: true,
      options: options.map(({ id, label, hint }) => ({ id, label: cut(label, 75), hint: cut(hint, 75) })), value: options.filter((o) => o.on).map((o) => o.id).join(' ') }] : [],
  };
}

/** @type {import('./index.js').FormKind} */
export default {
  handles: (id) => ID.test(id),
  connects: true,
  async submit({ user, id, values, bots, db, tools }) {
    const [, botId, opened] = ID.exec(id);
    const bot = bots.find((b) => b.id === botId);
    const now = bot && tools && !tools.off ? await choices(db, user.id, botId, tools) : null;
    if (!now) return { answer: GONE };
    const again = `Your tools were changed since you opened the form. Nothing was changed now. Open it again with /archie tools ${bot.name}.`;
    if (stamp(now.options, tools) !== opened) return { answer: again };
    if (typeof values.tools !== 'string') return { answer: 'Nothing was changed.' };
    const picked = values.tools.split(' ');
    const changed = now.options.filter((o) => picked.includes(o.id) !== o.on);
    if (!changed.length) return { answer: 'Nothing was changed.' };
    const [on, off] = [changed.filter((o) => !o.on), changed.filter((o) => o.on)];
    const asked = changed.map((o) => (o.id.startsWith('+') ? { add: o.id.slice(1) } : { id: o.id, gen: o.gen, access: o.access, on: !o.on }));
    return { save: async (tx) => {
      const { rows: [{ came }] } = await tx.query('SELECT bot_tools_set($1, $2, $3, $4) AS came', [user.id, botId, tools.relay, JSON.stringify(asked)]);
      if (came === 'gone') return { answer: GONE };
      if (came === 'full') return { answer: `You can connect ${MOST_TOOLS} tools at most. Nothing was changed. Disconnect one on your private page first.` };
      if (came !== 'done') return { answer: again };
      const said = [[on, 'on'], [off, 'off']].filter(([which]) => which.length).map(([which, how]) => `${listed(which.map((o) => o.label))} ${which.length > 1 ? 'are' : 'is'} ${how}`).join(' and ');
      // Saved is not yet gone: the relay asks at each call, but without it what already runs in the sandbox can reach a tool until the worker has taken it out.
      const still = off.length && !tools.relay ? ` I'm taking ${off.length > 1 ? 'them' : 'it'} out of your sandbox now. Until that's done, work already under way may still reach ${off.length > 1 ? 'them' : 'it'}.` : '';
      return { answer: `Done: ${said} for ${bot.name}.${still}`, ...(off.length && { chore: { kind: 'edit_bot', args: { name: bot.name, botId, tools: true } } }) };
    } };
  },
};
