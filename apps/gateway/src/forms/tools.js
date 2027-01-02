// The form with a bot's tools: the ones its owner connected, and the ones that need no key and no sign-in, each on or off. Connecting any other
// takes a key or a sign-in, and those are never given in a chat: one is picked here, and the answer has a button that goes straight on with that
// one, on the tool's own page or at the key on the private page (apps/web/public/app.js: goOn).
import { createHash } from 'node:crypto';
import { MOST_TOOLS, ownAppsOf } from '@archie/db';

const ID = /^tools:([0-9a-f-]{36}):([\w-]{12})([\w-]{12})$/;
const MOST = 25; // options in one field, for Discord
const TYPED = '+'; // in the list of tools to connect: one they type in there. No tool has that name
const BUTTON = 'The button works for 15 minutes.';
const GONE = 'That bot or its tools aren\'t there any more. Nothing was changed.';

const listed = (words) => (words.length > 1 ? `${words.slice(0, -1).join(', ')} and ${words.at(-1)}` : words[0]);
const cut = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** What can be ticked for this bot. id: of the connection, or + and the name of one that isn't connected yet. connects: what takes a key or a sign-in, by name; again: it is connected, and
 * needs a new one. @returns {Promise<{ options: object[], connects: object[], others: string[] } | null>} */
async function choices(db, userId, botId, tools) {
  const { rows: [{ found }] } = await db.query('SELECT bot_tools($1, $2) AS found', [userId, botId]);
  if (!found) return null;
  const usable = (t) => t.status === 'active' && !tools.offHere(t.host) && !(tools.relay && t.extra);
  const connected = found.filter(usable).map((t) => {
    const known = t.ready && tools.ready.find((r) => r.name === t.ready);
    return { id: t.id, label: known?.label ?? t.name, hint: known?.about ?? t.host, sends: known?.sends, acts: known?.acts, on: t.on && tools.counts(t), gen: t.gen, access: t.access };
  });
  const taken = (r) => found.some((t) => t.host === new URL(r.url).hostname || t.name === r.name);
  // What goes through a bot's own app is only for a bot that has one. One that is on stays in the list, to be turned off.
  const its = tools.ready.some((r) => r.acts) ? (await ownAppsOf(db, userId)).get(botId) : null;
  const can = (o) => !o.acts || o.on || !!its?.has(o.acts);
  const more = tools.ready.filter((r) => !taken(r) && can(r)).map((r) => ({ id: `+${r.name}`, label: r.label, hint: r.about ?? new URL(r.url).hostname, sends: r.sends, acts: r.acts, on: false }));
  const again = found.filter((t) => t.status === 'error' && !tools.offHere(t.host) && !(tools.relay && t.extra))
    .map((t) => ({ id: t.name, label: tools.connects.find((c) => c.host === t.host)?.label ?? t.name, was: `${t.id}.${t.gen}`, host: t.host, again: true }));
  const connects = [...again, ...tools.connects.filter((c) => !found.some((t) => t.host === c.host || t.name === c.name)).map((c) => ({ id: c.name, label: c.label, was: '', host: c.host, how: c.how }))].slice(0, MOST - 1);
  return { options: [...connected.filter(can), ...more].slice(0, MOST), connects: [...connects, { id: TYPED, label: 'Another one, by its address' }],
    others: found.filter((t) => !usable(t) && t.status !== 'revoked' && !again.some((a) => a.id === t.name)).map((t) => t.name) };
}
const hash = (what) => createHash('sha256').update(JSON.stringify(what)).digest('base64url').slice(0, 12);
/** Of what the form showed: another key for a tool, or a tool turned on or off anywhere else, makes it another form. */
const stamp = (options, tools) => hash([tools.relay, options.map((o) => [o.id, o.gen, o.access, o.on])]);
/** And of what could be connected. By itself, because the button comes after the tools were saved, and also when the same answer is given again. */
const offers = (connects) => hash(connects.map((c) => [c.id, c.was, c.host, c.how]));

const HINTS = { sign_in: 'You sign in on its own page', key: 'Takes a key, on your private page', app: 'Takes a short setup, on your private page' };
const short = (label) => label.replace(/ \(.*/, ''); // without what it is for
/** What the button leads to. The page says the rest before a key is given there; a sign-in starts at once, so it is said here. */
function next(c, bot) {
  if (c.id === TYPED) return 'The button opens your private page, where you give the tool\'s address.';
  const name = short(c.label);
  if (c.again) return `The button goes on with ${name}: you sign in again or give a new key, never here.`;
  return c.how === 'key' ? `${name} needs a key. The button opens your private page right where you paste it. Never send a key in a chat.`
    : c.how === 'app' ? `${name} needs a short setup first. The button opens your private page, which takes you through it. Never send a secret in a chat.`
    : `The button takes you to ${name}'s own page to sign in. Then ${bot.name} can use it. The company may get what your bots send it, and what the tool answers goes to your bots: connect it only if you trust it.`;
}

function note(options, others, tools) {
  const lookUps = options.filter((o) => o.sends && !o.acts);
  const own = options.filter((o) => o.acts);
  return [
    tools.relay && 'archie contacts a tool that is on by itself, with your key or sign-in if it has one, to see what it offers. Each thing the bot then does with it waits for your Allow. That message shows the tool\'s whole address in your chat, so turn it on only if nothing in the address is secret.',
    lookUps.length && `archie looks these up itself, without asking you each time:\n${lookUps.map((o) => `${o.label}: ${o.sends}`).join('\n')}`,
    own.length && `The bot does these with its own app. Each change waits for your Allow, unless you let the bot work on its own. Looking something up there asks you only where others can read the answer:\n${own.map((o) => `${o.label}: ${o.sends}`).join('\n')}`,
    others.length && `Not shown, because they need something from you on your private page: ${others.join(', ')}.`,
  ].filter(Boolean).join('\n\n');
}

/** @returns {Promise<import('./index.js').Form | null>} */
export async function toolsForm({ db, userId, bot, tools }) {
  const now = await choices(db, userId, bot.id, tools);
  if (!now) return null;
  const { options, connects, others } = now;
  return {
    id: `tools:${bot.id}:${stamp(options, tools)}${offers(connects)}`, title: `Tools of ${bot.name}`, note: note(options, others, tools),
    fields: [...(options.length ? [{ id: 'tools', label: 'Tools it can use', hint: 'Pick the ones it may use. Take one away to turn it off.', several: true,
      options: options.map(({ id, label, hint }) => ({ id, label: cut(label, 75), hint: cut(hint, 75) })), value: options.filter((o) => o.on).map((o) => o.id).join(' ') }] : []),
      { id: 'connect', label: 'Connect another tool', hint: 'Pick one and press the button that comes next. It is then on for this bot.', value: '',
        options: connects.map((c) => ({ id: c.id, label: cut(c.label, 75), hint: c.again ? 'Connected, but it needs you again' : HINTS[c.how] })) }],
  };
}

/** @type {import('./index.js').FormKind} */
export default {
  handles: (id) => ID.test(id),
  connects: true,
  async link({ user, id, values, bots, db, tools, answer }) {
    const bot = answer.endsWith(BUTTON) && // not when nothing was done, like with an old form
      values.connect && bots.find((b) => b.id === ID.exec(id)[1]);
    const now = bot && tools && !tools.off ? await choices(db, user.id, bot.id, tools) : null;
    const c = now && offers(now.connects) === ID.exec(id)[3] && now.connects.find((x) => x.id === values.connect);
    return c ? { label: c.id === TYPED ? 'Open your private page' : cut(`Connect ${short(c.label)}`, 75), tool: { name: c.id === TYPED ? '' : c.id, was: c.was ?? '', bot: bot.id } } : null;
  },
  async submit({ user, id, values, bots, db, tools }) {
    const [, botId, opened, offered] = ID.exec(id);
    const bot = bots.find((b) => b.id === botId);
    const now = bot && tools && !tools.off ? await choices(db, user.id, botId, tools) : null;
    if (!now) return { answer: GONE };
    const again = `Your tools were changed since you opened the form. Nothing was changed now. Open it again with /archie tools ${bot.name}.`;
    if (stamp(now.options, tools) !== opened || offers(now.connects) !== offered) return { answer: again };
    const asks = now.connects.find((c) => c.id === values.connect);
    const then = asks ? `${next(asks, bot)} ${BUTTON}` : '';
    const picked = typeof values.tools === 'string' ? values.tools.split(' ') : now.options.filter((o) => o.on).map((o) => o.id); // not sent: left as it is
    const changed = now.options.filter((o) => picked.includes(o.id) !== o.on);
    if (!changed.length) return { answer: then || 'Nothing was changed.' };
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
      return { answer: `Done: ${said} for ${bot.name}.${still}${then && `\n\n${then}`}`, ...(off.length && { chore: { kind: 'edit_bot', args: { name: bot.name, botId, tools: true } } }) };
    } };
  },
};
