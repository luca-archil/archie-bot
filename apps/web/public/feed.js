// "What they did", on archie's page: what the bots did in the last days (apps/web/src/api/feed.js). app.js says when it is on the screen.
// Everything in it was typed in a chat, came from a tool or was written by a bot, so it is only ever set as text.

const SERVICES = { slack: 'Slack', discord: 'Discord' };
const TOOL = {
  sent: 'with your OK', failed: 'with your OK, but it didn’t work', unknown: 'with your OK, but it isn’t clear whether it went through', not_sent: 'you said yes, but it stopped before it went out',
  approved: 'you said yes, it is about to go out', pending: 'waiting for your OK', declined: 'you said no, so nothing was sent', expired: 'you didn’t answer in time, so nothing was sent',
  // Of a bot that works on its own.
  alone_sent: 'by itself', alone_failed: 'by itself, but it didn’t work', alone_unknown: 'by itself, but it isn’t clear whether it went through', alone_not_sent: 'nobody stopped it, but it ended before it went out',
  alone_waiting: 'it goes only once you’ve been shown it',
  alone_approved: 'by itself, it is about to go out', alone_pending: 'it goes by itself in a moment, unless you stop it', alone_declined: 'you stopped it, so nothing was sent', alone_expired: 'it ran out of time, so nothing was sent',
};
const USED = ['sent', 'failed', 'unknown', 'alone_sent', 'alone_failed', 'alone_unknown'];
const ANSWER_MS = 10_000;
const MANY = 3; // so many answers in a row are one line

const oneLine = (text) => (text ?? '').replace(/\s+/g, ' ').trim();
const clock = (time) => new Date(time).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }).replace(' ', '\u00a0');
const midnight = (time) => new Date(time).setHours(0, 0, 0, 0);
function dayText(time, now) {
  const ago = Math.round((midnight(now) - midnight(time)) / 86_400_000);
  return ago <= 0 ? 'Today' : ago === 1 ? 'Yesterday' : new Date(time).toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' });
}
const where = (d) => (d.channel ? `in a ${SERVICES[d.channel] ?? 'chat'} channel` : '');
/** The words of one line. name: the bot's. many: the things it stands for, newest first. */
function words(name, many) {
  const [d] = many;
  const first = many.at(-1);
  const said = oneLine(d.said);
  const answer = oneLine(d.answer);
  const times = many.length > 1 && clock(first.at) !== clock(d.at) ? `${clock(first.at)} to ${clock(d.at)}` : clock(d.at);
  const text = (...parts) => [[name, times, ...parts].filter(Boolean).join(', '), answer].filter(Boolean).join('. ');
  if (d.kind === 'tool') {
    const what = `${d.service || 'a tool'}: ${oneLine(d.tool).replaceAll('_', ' ')}`;
    return [USED.includes(d.status) ? `Used ${what}` : `Wanted to use ${what}`, text(TOOL[d.status])];
  }
  if (d.kind === 'plan') return [oneLine(d.plan) || 'Something it was set to do', text({ running: 'working on it now', failed: 'couldn’t finish this' }[d.status] ?? 'done')];
  if (d.kind === 'wrote') return ['Wrote to you by itself', text()];
  if (d.kind === 'others') return [`Talked to others${many.length > 1 ? ` ${many.length} times` : ''}`, text(where(d))];
  if (d.status === 'running') return ['Is answering you now', text(where(d))];
  if (d.status === 'failed') return ['Couldn’t answer you', text(where(d))];
  if (many.length > 1) return [`Answered you ${many.length} times`, [[name, times, where(d)].filter(Boolean).join(', '), said && `Last: “${said}”`].filter(Boolean).join('. ')];
  return [said ? `Answered “${said}”` : 'Answered you', text(where(d))];
}

/**
 * The lines to show, by day, newest first. Answers and talks that follow each other are one line.
 * @param {object[]} did  newest first, as the server gives them
 * @param {(id: string) => string|null} nameOf  null: a bot that isn't there any more, which is left out
 */
export function feedDays(did, nameOf, now = Date.now()) {
  const days = [];
  for (const d of did) {
    if (nameOf(d.bot) === null) continue;
    const title = dayText(d.at, now);
    if (days.at(-1)?.title !== title) days.push({ title, groups: [] });
    const { groups } = days.at(-1);
    const last = groups.at(-1)?.[0];
    const joins = last && ['answer', 'others'].includes(d.kind) && ['bot', 'kind', 'status', 'channel'].every((k) => last[k] === d[k]);
    if (joins) groups.at(-1).push(d); else groups.push([d]);
  }
  return days.map(({ title, groups }) => ({ title, lines: groups
    .flatMap((g) => (g[0].kind === 'answer' && g.length < MANY ? g.map((d) => [d]) : [g]))
    .map((g) => { const [name, text] = words(nameOf(g[0].bot), g); return { bot: g[0].bot, kind: g[0].kind, title: name, text }; }) }));
}

/**
 * @param {{ $: Function, call: Function, line: Function, face: Function, open: Function, document: Document, AbortSignal: typeof AbortSignal, problem: (err: Error) => string }} o
 *   line, face: a line of a list, and a bot's small picture. open: what a press on a line opens
 */
export function createFeed({ $, call, line, face, open, document, AbortSignal, problem }) {
  let bots = [];
  let got = null; // the server's answer. { failed }: there was none
  let asking = 0; // which look is the latest; 0: it isn't on the screen
  let looks = 0;
  let waiting = false;
  let only = null; // the one bot to show
  let drawn = null;
  const make = (tag, textContent, more = {}) => Object.assign(document.createElement(tag), { textContent, ...more });

  /** quiet: what is there stays until the answer. With no answer it goes: something in it may have been forgotten since. */
  async function look(quiet = false) {
    const mine = asking = ++looks;
    waiting = true;
    if (!quiet) { got = null; draw(); }
    let answer;
    try { answer = await call('/api/feed', {}, AbortSignal.timeout(ANSWER_MS)); } catch (err) { answer = { failed: problem(err) }; }
    if (mine !== asking) return; // gone from the screen, or asked again
    waiting = false;
    got = answer;
    const held = document.activeElement?.closest?.('#feed-list button')?.textContent;
    draw();
    if (held && !document.activeElement?.closest?.('#feed-list button')) ([...$('feed-list').querySelectorAll('button')].find((b) => b.textContent === held) ?? $('feed-title')).focus({ preventScroll: true });
  }
  function draw() {
    const now = JSON.stringify([bots, got, only]);
    if (drawn === now) return; // keeps the place of someone who is tabbing
    drawn = now;
    const nameOf = (id) => { const b = bots.find((x) => x.id === id); return b ? b.displayName || b.name : null; };
    const pick = (id, name) => make('button', name, { className: 'quiet small', ariaPressed: String(only === id), onclick: () => { only = id; draw(); [...$('feed-bots').children].find((b) => b.ariaPressed === 'true')?.focus?.(); } });
    $('feed-bots').hidden = bots.length < 2;
    $('feed-bots').replaceChildren(...bots.length < 2 ? [] : [pick(null, 'Everyone'), ...bots.map((b) => pick(b.id, nameOf(b.id)))]);
    if (!got) return void $('feed-list').replaceChildren(make('p', 'Looking…', { role: 'status' }));
    if (got.failed) return void $('feed-list').replaceChildren(make('p', got.failed, { role: 'alert' }), make('button', 'Try again', { className: 'quiet small', onclick: () => look() }));
    const days = feedDays(got.did.filter((d) => !only || d.bot === only), nameOf);
    const parts = days.flatMap(({ title, lines }) => {
      const list = make('ul', '', { className: 'lines' });
      list.append(...lines.map((l) => { const i = bots.findIndex((b) => b.id === l.bot); return line(l.title, l.text, () => open(bots[i], l.kind), face(bots[i], i)); }));
      return [make('h2', title), list];
    });
    if (!days.length) parts.push(make('p', `Nothing in the last ${got.days} days${only ? ` from ${nameOf(only)}` : ''}.`));
    else if (got.more) parts.push(make('p', 'There was more before this. Only the latest is shown.'));
    $('feed-list').replaceChildren(...parts);
  }
  return {
    /** It is on the screen, with these bots. Looks again each time it comes there. */
    show(now) {
      if (document.hidden) return; // it looks when it is back in sight
      bots = now;
      if (!bots.some((b) => b.id === only)) only = null;
      if (asking) draw(); else look();
    },
    /** The page has just heard that the session is still theirs: the list is brought up to date with it, also when something was forgotten in another tab. */
    again() { if (asking && !waiting && !document.hidden) look(true); },
    /** It left the screen, or it isn't known any more whose session this is: nothing of it stays on the page. */
    hide() {
      if (!asking && !drawn) return;
      asking = 0;
      waiting = false;
      got = drawn = null;
      bots = [];
      $('feed-list').replaceChildren();
      $('feed-bots').replaceChildren();
    },
  };
}
