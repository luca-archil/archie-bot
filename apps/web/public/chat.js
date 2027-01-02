// The owner's chat with one of their bots, on archie's page (apps/web/src/api/chat.js). app.js says when it is on the screen, and with which bot.

/** How soon it asks again: while something is still to be answered, and otherwise. Only while it is in sight. */
const SOON = 1500;
const LATER = 5000;
const TICK = 250;
const ANSWER_MS = 10_000;
const FILES_MS = 180_000; // for a message with files to arrive
const MB = 1024 * 1024;
const MOST = { count: 8, one: 10 * MB, all: 15 * MB }; // FILE_LIMITS in packages/core/src/files.js
const PAUSE = 30 * 60_000; // after this long, a message says when it came
const READ = 'archie.read';
const PRESSED_MS = 15_000; // a card that nothing happened to by then can be pressed again

const WORDS = {
  chat_off: 'Chatting here has been switched off.',
  owner_only: 'Only the person who runs this archie can chat here.',
  no_such_bot: 'You don’t have that bot any more.',
  too_long: 'That’s too long for one message. It can have up to 4,000 characters.',
  too_many_waiting: 'Your last messages are still waiting to be read. Give it a moment, then send this one.',
  too_many_files: 'That’s too many files. You can send up to 8 with one message.',
  files_too_big: 'Those files are too big. One can have up to 10 MB, and all of them together 15 MB.',
  files_waiting: 'The files you sent before are still being read. Give it a moment, then send these.',
  paused: 'Your bots are paused. Press “Turn bots back on” in the menu, then send this.',
  no_such_button: 'That question isn’t open any more.',
};
/** What the bot is doing, in the line under its name (STEPS in packages/core/src/steps.js). */
const STEPS = {
  reads: 'Looking through its files…',
  writes: 'Writing something down…',
  web: 'Searching the web…',
  tool: 'Using a connected tool…',
  command: 'Running a command…',
  asks: 'Waiting for your OK',
  sends: 'About to send something',
};
/** Answers to press instead of typing. The bot has no part in what they say. */
const QUICK = { page: ['Sum this up', 'What matters most here?', 'Explain it simply'], first: ['What can you do?', 'Remind me of something'], question: ['Yes', 'No', 'You choose'], said: ['Tell me more', 'Make it shorter'] };
const OVER = ['chat_off', 'owner_only', 'no_such_bot']; // asking again doesn't help

const LINK = String.raw`https?:\/\/[^\s<>"]{1,2000}`;
const INLINE = new RegExp(String.raw`\x60([^\x60\n]{1,2000})\x60|\*\*([^\n]{1,2000}?)\*\*|\[([^\]\n]{1,500})\]\((${LINK}?)\)|(${LINK})|(?<![\w*])\*([^\s*][^*\n]{0,500})\*(?![\w*])`, 'g');

/**
 * What a bot wrote, as elements: bots write Markdown. Nothing in it is ever read as HTML, and a link always shows the address it leads to.
 * make(tag, className, text): a new element.
 */
export function written(text, make) {
  const inline = (to, s) => {
    let from = 0;
    for (const m of s.matchAll(INLINE)) {
      const [all, code, bold, title, address, bare, slanted] = m;
      let rest = '';
      let kid;
      if (code !== undefined) kid = make('code', '', code);
      else if (bold !== undefined) { kid = make('strong', '', ''); inline(kid, bold); }
      else if (slanted !== undefined) kid = make('em', '', slanted);
      else {
        let url = address ?? bare;
        if (bare) { url = bare.replace(/[.,;:!?'*_)\]]+$/, (end) => { rest = end; return ''; }); if (rest.startsWith(')') && url.includes('(')) { url += ')'; rest = rest.slice(1); } }
        let href = null;
        try { ({ href } = new URL(url)); } catch { /* no address after all */ }
        if (!href) continue;
        if (title !== undefined && title !== url) to.append(s.slice(from, m.index), `${title} (`);
        else to.append(s.slice(from, m.index));
        kid = Object.assign(make('a', '', href), { href, target: '_blank', rel: 'noopener noreferrer' });
        to.append(kid, title !== undefined && title !== url ? ')' : rest);
        from = m.index + all.length;
        continue;
      }
      to.append(s.slice(from, m.index), kid);
      from = m.index + all.length;
    }
    to.append(s.slice(from));
    return to;
  };
  const out = [];
  let lines = []; // of the paragraph that is being read
  const end = () => { if (lines.length) out.push(inline(make('p', '', ''), lines.join('\n'))); lines = []; };
  let fence = null;
  for (const line of text.split('\n')) {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (mark?.startsWith(fence.mark) && !line.trim().slice(mark.length)) { out.push(make('pre', '', fence.lines.join('\n'))); fence = null; } else fence.lines.push(line);
      continue;
    }
    if (mark) { end(); fence = { mark, lines: [] }; continue; }
    const [, title] = /^#{1,6}\s+(.+)$/.exec(line) ?? [];
    const [, room, point, said] = /^(\s*)([-*•]|\d{1,4}[.)])\s+(.+)$/.exec(line) ?? [];
    if (title) { end(); out.push(inline(make('p', 'heading', ''), title)); } else if (point) {
      end();
      const item = make('p', room.length > 1 ? 'item deep' : 'item', '');
      item.append(/\d/.test(point) ? `${point} ` : '• ');
      out.push(inline(item, said));
    } else if (line.trim()) lines.push(line); else end();
  }
  end();
  if (fence) out.push(make('pre', '', fence.lines.join('\n'))); // never closed
  return out;
}

/** The address of a page as it is shown: the site, or nothing if it is no address. */
export function siteOf(url) {
  try { const at = new URL(url); return ['http:', 'https:'].includes(at.protocol) ? at.host.replace(/^www\./, '') : ''; } catch { return ''; }
}

/** The most that is taken of a page: PAGE_CHAT.page in packages/db/src/page-chat.js. */
export const PAGE_MOST = 30_000;
/**
 * A web page to send along with a message, as it is shown before that and as it is sent: { title, url, text, part?, cut? }, or null if it is none. Both this page
 * and the server (api/chat.js) go by it, so what the person sees is what a bot gets. An address with a name and password in it loses them.
 */
export function tidyPage(page) {
  const words = (v) => (typeof v === 'string' ? v.replaceAll('\0', '').toWellFormed().trim() : '');
  const text = words(page?.text);
  let url;
  try { url = new URL(words(page?.url)); } catch { return null; }
  if (!text || !['http:', 'https:'].includes(url.protocol)) return null;
  url.username = url.password = '';
  if (url.href.length > 2000) url.search = url.hash = '';
  if (url.href.length > 2000) return null;
  const title = words(page.title).replace(/\s+/g, ' ').slice(0, 200).toWellFormed().trim();
  return { title: title || url.host, url: url.href, text: text.slice(0, PAGE_MOST).toWellFormed(), ...(page.part === true && { part: true }), ...((page.cut === true || text.length > PAGE_MOST) && { cut: true }) };
}

/** A number too long for a number: which of two came first. */
const later = (a, b) => (a.length === b.length ? a > b : a.length > b.length);

/**
 * @param {object} o
 *   call(path, body, signal): asks the server; fails with a code. wait(buttons, on): buttons that wait for an answer.
 *   touch: Enter starts a new line, as on a phone. over(): there is no such chat any more, so the page has to look what there is.
 *   storage(): what this browser keeps. Only the newest message that was on the screen, by bot: its number, nothing it says.
 */
export function createChat({ $, call, dropdown, wait, over, touch, storage, document, setTimeout, clearTimeout, AbortSignal }) {
  const make = (tag, className, textContent) => Object.assign(document.createElement(tag), { className, textContent });
  const field = $('chat-text');
  const log = $('chat-log');
  const drafts = new Map(); // what was typed and not sent, by bot
  const picked = new Map(); // the files to send with it, by bot
  const missed = new Map(); // why something wasn't sent, by bot, while another chat was on the screen: said when they are back
  const going = new Map(); // the cards that go by themselves: { el, until }, the line that says when
  let ticker = 0;
  const pressed = new Map(); // the buttons of a card that was answered here, until the card says so: { buttons, at, focus }. focus: the keyboard was on one of them
  const shown = new Map(); // the messages on the page, by id: { el, key, at }
  let bot = null; // whose chat is on the screen: { id, name }
  let typedFor = null; // the bot that what is in the field is for
  let since; // what the last answer gave
  let turn = 0; // which look is the newest
  let person = 0; // goes up when somebody else may be here
  let timer = 0;
  let sending = false;
  let uploading = null; // the bot that files are on their way to
  let waits = false; // something is still to be answered
  let forgot = false; // the next message starts a new conversation: the bot no longer has what it said last
  let toEnd = true; // the newest message is to be in sight, wherever the person has scrolled
  let trouble = ''; // with what they did last
  let page = null; // from the browser extension, to go with the next message, whichever bot that is to: { title, url, text, part?, cut? }
  let lost = false; // the last look failed
  let works = null; // what the bot works on: { id, stopping }. stopping: that was asked, here or elsewhere
  let line = null; // the one above what came since the chat was last open here: { el, over }

  const files = () => picked.get(typedFor) ?? [];
  const seen = () => { try { return JSON.parse(storage().getItem(READ)) ?? {}; } catch { return {}; } };
  const saw = (id) => { const all = seen(); if (all[bot.id] === id) return; try { storage().setItem(READ, JSON.stringify({ ...all, [bot.id]: id })); } catch { /* then there is no line */ } };
  const atEnd = () => !(log.scrollHeight - log.scrollTop - log.clientHeight >= 80);
  /** The newest message was on the screen, not only below what the person is reading. */
  const read = () => { if (bot && shown.size && !document.hidden && atEnd()) saw([...shown.keys()].reduce((a, b) => (later(a, b) ? a : b))); };
  log.onscroll = read;
  const busy = (on, doing, paused) => {
    const words = !on ? (paused ? 'Paused' : 'Here when you need me') : Object.hasOwn(STEPS, doing ?? '') ? STEPS[doing] : 'On it…';
    if ($('chat-waiting').textContent !== words) $('chat-waiting').textContent = words; // read out once
    $('chat-top').classList.toggle('works', on && doing !== 'asks');
  };
  /** The quick answers that fit what was said last: none while the page may be behind, something is to be answered, a question with buttons is the last thing there, it was stopped, the bot no longer has what it said, or something is typed. */
  function quick() {
    const row = $('chat-quick');
    const last = shown.size ? shown.get([...shown.keys()].reduce((a, b) => (later(a, b) ? a : b))).m : null;
    const fits = !bot || since === undefined || lost || waits || sending || field.value.trim() || files().length ? null
      : page ? 'page' : !last ? 'first' : last.mine || !last.bot || last.buttons.length || forgot || last.text.startsWith('Stopped') ? null : /[?？؟][\s*_"”’)\p{Extended_Pictographic}\uFE0F]*$/u.test(last.text) ? 'question' : 'said';
    if ((row.dataset.fits || null) === fits) return;
    const low = atEnd();
    const had = row.contains(document.activeElement);
    row.dataset.fits = fits ?? '';
    row.replaceChildren(...(QUICK[fits] ?? []).map((text) => Object.assign(make('button', '', text), { type: 'button', onclick: () => send(text) })));
    row.hidden = !fits;
    if (had) log.focus({ preventScroll: true });
    if (low) log.scrollTop = log.scrollHeight; // the row takes some of the room
  }

  /** Stop, while there is something to stop. It stays where it is until the bot has stopped, so that a second press isn't one on something else. */
  function stoppable(run, stopping = false) {
    works = run ? { id: run, stopping: stopping || (works?.id === run && works.stopping) } : null;
    const row = $('chat-stopping');
    const b = $('chat-stop');
    const low = atEnd();
    const had = document.activeElement === b;
    const words = works?.stopping ? 'Stopping…' : 'Stop';
    if (b.textContent !== words) b.textContent = words;
    b.ariaDisabled = String(!!works?.stopping);
    if (row.hidden === !works) return;
    row.hidden = !works;
    if (had && !works) log.focus({ preventScroll: true });
    if (low) log.scrollTop = log.scrollHeight;
  }
  async function stop() {
    if (!works || works.stopping || !bot) return;
    const who = person;
    const [from, { id: run }] = [bot.id, works];
    stoppable(run, true);
    trouble = '';
    status();
    let code = null;
    try { await call('/api/chat/stop', { bot: from, run }, AbortSignal.timeout(ANSWER_MS)); } catch (err) { code = err.code ?? 'failed'; }
    if (who !== person || bot?.id !== from) return;
    if (code) {
      if (works?.id === run) { works.stopping = false; stoppable(run); }
      trouble = WORDS[code] ?? 'We couldn’t tell if that arrived. If it goes on, press Stop again.';
      status();
    }
    look();
  }
  $('chat-stop').onclick = stop;

  const status = () => { $('chat-problem').textContent = trouble || (lost ? 'Can’t reach archie just now. Trying again…' : uploading && uploading === bot?.id ? 'Sending your files…' : ''); };
  const grow = () => { field.style.height = 'auto'; if (field.scrollHeight) field.style.height = `${field.scrollHeight}px`; };

  /** A web page to go with the next message: what it is, and all of what is sent. null: none. */
  function attach(sent) {
    page = sent;
    const box = $('chat-page');
    box.hidden = !page;
    box.replaceChildren();
    if (page) {
      const all = make('details', '', '');
      all.append(make('summary', '', `${page.part ? 'The part you selected' : 'The page'} on ${siteOf(page.url)}${page.cut ? ', only the beginning' : ''}. See what is sent`), make('pre', '', `${page.url}\n\n${page.text}`));
      const off = Object.assign(make('button', '', '×'), { type: 'button', ariaLabel: 'Don’t send this page', onclick: () => { attach(null); field.focus({ preventScroll: true }); } });
      box.append(make('strong', '', page.title), all, off);
    }
    quick();
  }
  /** The files to send, above where the person writes. */
  function drawFiles() {
    const low = atEnd();
    $('chat-files').hidden = !files().length;
    $('chat-files').replaceChildren(...files().map((f, i) => {
      const li = make('li', '', '');
      const off = Object.assign(make('button', '', '×'), { type: 'button', ariaLabel: `Remove ${f.name}`, disabled: uploading === typedFor });
      off.onclick = () => {
        picked.set(typedFor, files().filter((x) => x !== f));
        trouble = '';
        status();
        drawFiles();
        ($('chat-files').children[Math.min(i, files().length - 1)]?.lastChild ?? $('chat-attach')).focus();
      };
      li.append(make('span', '', f.name), off);
      return li;
    }));
    quick();
    if (low) log.scrollTop = log.scrollHeight;
  }
  /** Those that fit go with the message; the page says why another doesn't. */
  function add(list) {
    if (!bot || uploading === typedFor || !list.length) return;
    const now = [...files()];
    trouble = '';
    for (const f of list) {
      if (now.length >= MOST.count) { trouble = 'You can send up to 8 files with one message. The rest weren’t added.'; break; }
      if (!f.size) trouble = `“${f.name}” is empty, so it wasn’t added.`;
      else if (f.size > MOST.one) trouble = `“${f.name}” is too big. A file can have up to 10 MB.`;
      else if (now.reduce((n, x) => n + x.size, f.size) > MOST.all) trouble = `“${f.name}” wasn’t added: together the files can have up to 15 MB.`;
      else now.push(f);
    }
    picked.set(typedFor, now);
    status();
    drawFiles();
  }

  /** Takes the messages off the page. What was typed stays, for when the same person is back. cut: because the server can't be reached. */
  function hide(cut = false) {
    turn++;
    clearTimeout(timer);
    bot = null;
    since = undefined;
    trouble = '';
    lost = cut;
    toEnd = true;
    shown.clear();
    pressed.clear();
    going.clear();
    clearTimeout(ticker);
    log.replaceChildren();
    line = null;
    waits = false;
    quick();
    stoppable(null);
    $('chat-waiting').textContent = '';
    $('chat-top').classList.toggle('works', false);
    $('chat-empty').hidden = true;
    status();
  }
  /** Somebody else may be here now: what was typed goes too. */
  function drop() {
    person++;
    sending = false; // what is on its way is the last person's
    uploading = null;
    wait([$('chat-send')], false);
    hide();
    attach(null);
    drafts.clear();
    picked.clear();
    missed.clear();
    typedFor = null;
    field.value = '';
    grow();
    drawFiles();
  }
  /** This bot's chat is on the screen. Said each time the page is drawn. */
  function show(b) {
    if (document.hidden) return; // it looks again when it is back in sight
    if (bot?.id === b.id) { bot = b; return; }
    hide();
    bot = b;
    trouble = missed.get(b.id) ?? '';
    missed.delete(b.id);
    status();
    if (typedFor !== b.id) {
      typedFor = b.id;
      field.value = drafts.get(b.id) ?? '';
      grow();
      drawFiles();
    }
    look();
  }

  async function look() {
    clearTimeout(timer);
    const mine = ++turn;
    const asked = performance.now(); // not the clock, which can be set back
    let next = LATER;
    try {
      const found = await call('/api/chat', { bot: bot.id, ...(since !== undefined && { since }) }, AbortSignal.timeout(ANSWER_MS));
      if (mine !== turn) return;
      if (!Array.isArray(found.messages)) throw Object.assign(new Error(), { code: 'failed' });
      draw(found, asked);
      since = found.since;
      lost = false;
      quick();
      if (found.waiting || going.size) next = SOON;
    } catch (err) {
      if (mine !== turn) return;
      if (OVER.includes(err.code)) { trouble = WORDS[err.code]; status(); over(); return; }
      lost = true;
      quick(); // the talk may have gone on elsewhere
    }
    status();
    timer = setTimeout(look, next);
  }

  /** What is left on the cards that go by themselves. The server says how long; here it only counts down, and the next look puts it right. */
  function count() {
    clearTimeout(ticker);
    for (const [id, { el, until }] of going) {
      const left = Math.ceil((until - performance.now()) / 1000);
      const says = pressed.has(id) ? 'Pressed. One moment…' : until === null ? 'It won’t go by itself any more. Press Send now if you still want it.' : left > 0 ? `Goes by itself in ${left} ${left === 1 ? 'second' : 'seconds'}` : 'Going now';
      if (el.textContent !== says) el.textContent = says;
    }
    if (going.size) ticker = setTimeout(count, TICK);
  }

  /** asked: when the server was asked, so that what it takes to answer never shows more time than there is. */
  function draw({ messages, whole, waiting, paused, doing, goesOn, run, stopping }, asked) {
    const low = toEnd || atEnd();
    log.ariaLive = shown.size ? 'polite' : 'off'; // a chat that opens isn't read out from the start
    if (whole) {
      const now = new Set(messages.map((m) => m.id));
      for (const [id, { el }] of shown) if (!now.has(id)) { el.remove(); shown.delete(id); pressed.delete(id); going.delete(id); }
    }
    if (line && ![...shown.values()].some(({ el }) => el === line.over)) { line.el.remove(); line = null; }
    const last = since === undefined ? seen()[bot.id] : null;
    let changed = false;
    for (const m of messages) {
      const counts = m.goes !== undefined;
      const key = JSON.stringify([m.text, m.buttons, counts]); // its files never change
      const had = shown.get(m.id);
      const until = m.goes === false ? null : asked + m.goes;
      if (had?.key === key) { if (counts) going.get(m.id).until = until; continue; }
      if (counts) going.set(m.id, { el: Object.assign(make('p', 'goes', ''), { role: 'timer', ariaLive: 'off' }), until }); else going.delete(m.id); // not read out each second: the card says it too
      changed = true;
      if (had) { had.key = key; had.m = m; fill(had.el, m, had.when); continue; }
      const all = [...shown];
      const after = all.filter(([id]) => later(id, m.id)).sort(([a], [b]) => (later(a, b) ? 1 : -1))[0]; // one that was saved a little late goes to its place
      const before = Math.max(0, ...all.filter(([id]) => later(m.id, id)).map(([, x]) => x.at));
      const at = Date.parse(m.at);
      const when = at - before > PAUSE;
      const el = make('div', '', '');
      el.tabIndex = -1;
      fill(el, m, when);
      if (after) log.insertBefore(el, after[1].el); else log.append(el);
      shown.set(m.id, { el, key, at, when, m });
    }
    const first = typeof last === 'string' && messages.filter((m) => !m.mine && later(m.id, last)).map((m) => m.id).sort((a, b) => (later(a, b) ? 1 : -1))[0];
    if (first) {
      line = { el: make('p', 'new-line', 'New'), over: shown.get(first).el };
      log.insertBefore(line.el, line.over);
    }
    for (const [id, { buttons, at }] of pressed) if (!waiting && Date.now() - at > PRESSED_MS) { wait(buttons, false); pressed.delete(id); }
    count();
    busy(waiting, doing, paused);
    stoppable(run, stopping);
    waits = waiting || paused === true;
    forgot = goesOn === false;
    $('chat-empty').hidden = shown.size > 0;
    if (low && (changed || waiting)) log.scrollTop = log.scrollHeight;
    const newest = [...shown.values()].at(-1);
    if (low && changed && newest?.m.buttons.length && log.scrollTop > newest.el.offsetTop) log.scrollTop = newest.el.offsetTop; // a question that is taller than the screen: from its start, not from its buttons
    if (first && log.scrollTop > line.el.offsetTop) log.scrollTop = line.el.offsetTop; // more is new than fits: from its start
    toEnd = false;
    read();
  }

  /** A question in parts (CardLook in packages/core/src/interfaces.js), and once it is over how it ended instead of what comes after its box. */
  function asked(look) {
    const box = make('div', 'sends', '');
    for (const { name, value, deep } of look.box) {
      const one = make('div', deep ? `deep${deep}` : '', '');
      if (name !== undefined) one.append(make('p', 'name', name));
      one.append(make('p', '', value));
      box.append(one);
    }
    if (!look.box.length) box.append(make('p', '', '(nothing but the request itself)'));
    return [make('p', 'heading', look.title), ...(look.before ? [make('p', '', look.before)] : []), box, ...look.after.map((t) => make('p', 'after', t))];
  }

  function fill(el, m, when) {
    const here = el.contains(document.activeElement) || (pressed.get(m.id)?.focus && document.activeElement === document.body);
    pressed.delete(m.id);
    el.className = `message ${m.mine ? 'mine' : m.bot ? 'theirs' : 'theirs archie'}`;
    const say = make('div', 'bubble', '');
    if (m.buttons.length) say.className = 'bubble ask';
    say.append(make('span', m.mine || m.bot ? 'unseen' : 'from', m.mine ? 'You: ' : m.bot ? `${bot.name}: ` : 'archie'));
    // A question is shown as it was written, to the letter: what is allowed there must be what is read there.
    if (m.look) say.append(...asked(m.look)); else if (m.mine || m.buttons.length) { if (m.text) say.append(make('p', '', m.text)); } else say.append(...written(m.text, make));
    if (m.page && siteOf(m.page.url)) {
      const from = make('p', 'sent-page', m.page.part ? 'With part of ' : 'With ');
      from.append(Object.assign(make('a', '', m.page.title), { href: m.page.url, target: '_blank', rel: 'noopener noreferrer' }), ` (${siteOf(m.page.url)})`);
      say.append(from);
    }
    for (const f of m.files ?? []) {
      const p = make('p', 'file', '');
      p.append(make('span', 'unseen', 'File: '), f.name);
      say.append(p);
    }
    if (m.buttons.length) {
      const row = make('div', 'row', '');
      const buttons = m.buttons.map(({ action, label, style }) => {
        const b = make('button', style === 'primary' ? 'small' : 'small quiet', label);
        b.onclick = () => (action.startsWith('tool:edit:') ? change(m.id, action, row, buttons, b) : action.startsWith('tool:always:') ? always(m.id, action, row, buttons, b) : press(m.id, action, buttons));
        return b;
      });
      row.append(...buttons);
      if (going.has(m.id)) say.append(going.get(m.id).el);
      say.append(row);
    }
    const parts = when ? [make('p', 'when', new Date(m.at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }))] : [];
    el.replaceChildren(...parts, say);
    if (here) el.focus({ preventScroll: true }); // the button that had it is gone
  }

  async function press(message, action, buttons) {
    const who = person;
    const from = bot;
    const counted = going.has(message); // the card can be over before the answer is here
    pressed.set(message, { buttons, at: Date.now(), focus: buttons.includes(document.activeElement) }); // a button that waits loses it
    wait(buttons, true);
    if (going.size) count();
    trouble = '';
    status();
    let code = null;
    try { await call('/api/chat/press', { message, action }, AbortSignal.timeout(ANSWER_MS)); } catch (err) { code = err.code ?? 'failed'; }
    if (who !== person || !bot || bot.id !== from.id) return;
    if (code) {
      wait(buttons, false);
      pressed.delete(message);
      trouble = code === 'no_such_button' && counted ? 'That came too late. The card says how it ended.' : WORDS[code] ?? 'We couldn’t tell if that arrived. If nothing changes in a moment, press it again.';
      status();
    } else if (action.startsWith('wake:try:') && pressed.get(message)?.buttons === buttons) { // Try it now answers under the card, which can still be allowed or declined
      const { focus } = pressed.get(message);
      wait(buttons, false);
      pressed.delete(message);
      if (focus && document.activeElement === document.body) buttons.at(-1).focus({ preventScroll: true });
      toEnd = true;
    }
    look();
  }

  /** What a button of a card opens in it, in place of the buttons: asked for at `path`. Null when it didn't open. ask: for what comes of it. gone: that card is over, or not in sight any more. */
  async function open(path, message, action, buttons, button) {
    const who = person;
    const from = bot;
    const card = shown.get(message);
    const key = card?.key;
    const gone = () => who !== person || bot?.id !== from.id || shown.get(message) !== card || card.key !== key; // the card may be over by now
    const ask = async (to, more) => {
      try { return await call(to, { message, action, ...more }, AbortSignal.timeout(ANSWER_MS)); } catch (err) { return { code: err.code ?? 'failed' }; }
    };
    wait(buttons, true);
    trouble = '';
    status();
    const got = await ask(path);
    if (gone()) return null;
    wait(buttons, false);
    if (got.code) { trouble = WORDS[got.code] ?? `That didn’t open. Press ${button.textContent} again in a moment.`; status(); look(); button.focus({ preventScroll: true }); return null; }
    return { got, ask, gone };
  }
  /** It was saved: nothing in the card can be pressed until it changes. */
  const saved = (message, buttons) => { wait(buttons, true); pressed.set(message, { buttons, at: Date.now(), focus: true }); toEnd = true; waits = true; quick(); look(); };

  /** Don't ask again: what will not be asked any more, and for how long. Only Yes here does it, and it sends the request that waits. */
  async function always(message, action, row, buttons, button) {
    const { got, ask, gone } = await open('/api/chat/always', message, action, buttons, button) ?? {};
    if (!got) return;
    const form = make('form', 'change', '');
    const says = got.says.map((text) => make('p', '', text));
    const pick = Object.assign(dropdown('For how long?', got.days.map(({ id, label }) => [String(id), label])), { id: `always-${message}` });
    const yes = Object.assign(make('button', 'small', 'Yes, don’t ask again'), { type: 'submit' });
    const back = Object.assign(make('button', 'small quiet', 'Cancel'), { type: 'button' });
    const problem = make('p', 'wrong', '');
    problem.setAttribute('role', 'alert');
    const both = make('div', 'row', '');
    both.append(yes, back);
    form.append(...says, Object.assign(make('label', '', 'For how long?'), { htmlFor: pick.id }), pick, problem, both);
    back.onclick = () => { form.remove(); row.hidden = false; button.focus(); };
    form.onsubmit = async (e) => {
      e.preventDefault();
      if (yes.disabled) return;
      wait([yes, back], true);
      problem.textContent = '';
      const said = await ask('/api/chat/stand', { covers: got.covers, days: pick.value });
      if (gone()) return;
      if (said.made === 'made') { saved(message, [yes, back]); return; }
      wait([yes, back], false);
      problem.textContent = said.made === 'many' ? 'This bot already has as many of these as it can. Stop one in its settings first. Nothing was sent.' : WORDS[said.code] ?? 'We couldn’t tell if that was saved. If this card doesn’t change in a moment, press it again.';
      look();
      yes.focus({ preventScroll: true });
    };
    row.hidden = true;
    row.after(form);
    says[0].tabIndex = -1;
    says[0].focus(); // what it says, not its button: a key held down would answer it
  }

  /** The words of a request, to change before it is allowed: a form in its card, in place of the buttons. Saved, that card is over and a new one asks. */
  async function change(message, action, row, buttons, button) {
    const { got, ask, gone } = await open('/api/chat/edit', message, action, buttons, button) ?? {};
    if (!got) return;
    const form = make('form', 'change', '');
    const fits = (text) => { text.style.height = 'auto'; if (text.scrollHeight) text.style.height = `${text.scrollHeight + 5}px`; }; // its border too
    const fields = got.fields.map(({ id, label, value }) => {
      const text = Object.assign(make('textarea', '', ''), { id: `change-${message}-${id}`, value, rows: 1 });
      const wrong = Object.assign(make('p', 'wrong', ''), { id: `${text.id}-wrong`, hidden: true });
      text.oninput = () => fits(text);
      text.setAttribute('aria-describedby', wrong.id);
      form.append(Object.assign(make('label', '', label), { htmlFor: text.id }), text, wrong);
      return { id, text, wrong };
    });
    const save = Object.assign(make('button', 'small', 'Save'), { type: 'submit' });
    const back = Object.assign(make('button', 'small quiet', 'Cancel'), { type: 'button' });
    const problem = make('p', 'wrong', '');
    problem.setAttribute('role', 'alert');
    const both = make('div', 'row', '');
    both.append(save, back);
    form.append(make('p', '', 'Saving sends nothing yet. You get a new card to allow or decline.'), problem, both);
    const close = () => { form.remove(); row.hidden = false; button.focus(); };
    back.onclick = close;
    form.onsubmit = async (e) => {
      e.preventDefault();
      if (save.disabled) return;
      wait([save, back], true);
      problem.textContent = '';
      const said = await ask('/api/chat/change', { values: Object.fromEntries(fields.map(({ id, text }) => [id, text.value])) });
      if (gone()) return;
      wait([save, back], false);
      for (const { id, text, wrong } of fields) {
        wrong.textContent = said.errors?.[id] ?? '';
        wrong.hidden = !wrong.textContent;
        text.setAttribute('aria-invalid', String(!wrong.hidden));
      }
      if (said.errors) { fields.find(({ wrong }) => !wrong.hidden)?.text.focus(); return; }
      if (said.code) { problem.textContent = WORDS[said.code] ?? 'We couldn’t tell if that was saved. If this card doesn’t change in a moment, save it again.'; look(); save.focus({ preventScroll: true }); return; }
      if (said.changed) saved(message, [save, back]); else close();
    };
    row.hidden = true;
    row.after(form);
    for (const { text } of fields) fits(text);
    fields[0].text.focus();
    form.scrollIntoView({ block: form.offsetHeight > log.clientHeight ? 'start' : 'nearest' }); // with Save and Cancel, or from its first field if it is taller than the screen
  }

  /** What was typed, with the files that were added, or a quick answer. */
  async function send(answer) {
    const text = answer ?? field.value.trim();
    const sent = answer === undefined ? files() : [];
    if ((!text && !sent.length) || sending || !bot) return;
    const who = person;
    const to = bot.id;
    const along = page;
    sending = true;
    quick();
    wait([$('chat-send')], true);
    trouble = '';
    if (sent.length) { uploading = to; drawFiles(); }
    status();
    let code = null;
    // With files: a line that says what they are, then what is in them (unpack in apps/web/src/api/chat.js).
    const said = { bot: to, text, ...(along && { page: along }) };
    const body = sent.length ? new Blob([`${JSON.stringify({ ...said, files: sent.map(({ name, type, size }) => ({ name, type, size })) })}\n`, ...sent]) : said;
    try { await call('/api/chat/send', body, AbortSignal.timeout(sent.length ? FILES_MS : ANSWER_MS)); } catch (err) { code = err.code ?? 'failed'; }
    // A browser doesn't send a file that is not as it was when it was added, and doesn't say so either.
    let changed = null;
    if (code && !WORDS[code]) for (const f of sent) if (!changed) await f.slice(0, 1).arrayBuffer().catch(() => { changed = f; });
    if (who !== person) return;
    sending = false;
    uploading = null;
    wait([$('chat-send')], false);
    if (!code && along && page === along) attach(null);
    if (!code && sent.length) picked.delete(to);
    if (sent.length) drawFiles();
    if (!code && answer === undefined) {
      if (drafts.get(to)?.trim() === text) drafts.delete(to);
      if (typedFor === to && field.value.trim() === text) { field.value = ''; grow(); }
    }
    const why = !code ? '' : changed ? `“${changed.name}” was changed or moved after you added it, so nothing was sent. Remove it and add it again.`
      : WORDS[code] ?? 'We couldn’t tell if that was sent. If it doesn’t show up above in a moment, send it again.';
    if (bot?.id !== to) { if (why) missed.set(to, why); quick(); return; }
    if (why) trouble = why;
    else { toEnd = true; waits = true; }
    quick();
    status();
    look();
  }

  field.oninput = () => { if (typedFor) drafts.set(typedFor, field.value); grow(); quick(); };
  field.onkeydown = (e) => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing || touch()) return;
    e.preventDefault();
    send();
  };
  $('chat-attach').onclick = () => $('chat-pick').click();
  $('chat-pick').onchange = () => { add([...$('chat-pick').files]); $('chat-pick').value = ''; }; // the same one can be added again
  field.onpaste = (e) => {
    const list = [...e.clipboardData?.files ?? []];
    if (!list.length || e.clipboardData.getData('text/plain')) return; // words copied from a document come with a picture of them
    e.preventDefault();
    add(list);
  };
  const room = $('chat');
  const dragged = (on) => room.classList.toggle('dropping', on);
  room.ondragover = (e) => { if (e.dataTransfer?.types.includes('Files')) { e.preventDefault(); dragged(true); } };
  room.ondragleave = (e) => { if (!room.contains(e.relatedTarget)) dragged(false); };
  room.ondrop = (e) => {
    dragged(false);
    if (!e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault(); // the browser would open it
    if ([...e.dataTransfer.items ?? []].some((i) => i.webkitGetAsEntry?.()?.isDirectory)) { trouble = 'A folder can’t be sent. Add the files in it instead.'; status(); return; }
    add([...e.dataTransfer.files]);
  };
  $('chat-form').onsubmit = (e) => { e.preventDefault(); field.focus({ preventScroll: true }); send(); }; // for the next one: a phone's keyboard stays open
  return { show, hide, drop, attach };
}
