// Under a bot's plans: private links that wake it when another service posts to them. A link is shown once, when it is made, and nowhere
// else on the page; what it does then is one of the bot's plans, in the list above.
/** @param {{ $: Function, call: Function, document: Document, navigator: Navigator, problems: Record<string, string>, over: () => Promise<void> }} o  over: brings the page up to date */
export function createLinks({ $, call, document, navigator, problems, over }) {
  let of = null; // whose: the bot's id
  let made = null; // { id, url }: the link that was just made
  let parts = null;
  let said = ''; // what went wrong, or how it went
  let busy = false;
  let turn = 0; // goes up when what is on its way is not for the screen any more
  const make = (tag, props = {}) => Object.assign(document.createElement(tag), props);

  /** One request. What went wrong is said here, next to the button; true when it worked. */
  async function send(path, body) {
    if (busy) return false;
    const mine = turn;
    busy = true;
    said = '';
    draw();
    let done = null;
    try { done = await call(path, body); } catch (err) {
      if (mine !== turn) return false;
      said = problems[err.code] ?? problems.failed;
    }
    if (mine !== turn) return false;
    busy = false;
    if (done && !done.ok) said = done.message ?? problems[done.error] ?? problems.failed;
    if (done?.url) made = { id: done.id, url: done.url };
    draw();
    await over();
    return !!done?.ok && mine === turn;
  }
  const seeLink = () => { parts.link.focus({ preventScroll: true }); parts.shown.scrollIntoView({ block: 'nearest' }); };

  function build(box) {
    const form = make('form', { className: 'share' });
    const label = make('label', { textContent: 'What should it do when something arrives?' });
    const prompt = make('textarea', { rows: 3, maxLength: 4000, required: true, placeholder: 'Tell me who filled in the form and what they want' });
    label.append(prompt);
    const row = make('div', { className: 'row' });
    const button = make('button', { type: 'submit', className: 'small', textContent: 'Make a link' });
    row.append(button);
    form.append(label, row);
    form.onsubmit = async (e) => {
      e.preventDefault();
      if (await send('/api/hooks/create', { botId: of, prompt: prompt.value })) { prompt.value = ''; seeLink(); }
    };
    const shown = make('div', { className: 'new-link', hidden: true });
    const link = make('input', { readOnly: true, ariaLabel: 'The new link', autocomplete: 'off', onfocus: () => link.select() });
    const copied = make('p', { className: 'job', role: 'status' });
    const buttons = make('div', { className: 'row' });
    buttons.append(make('button', { type: 'button', className: 'small', textContent: 'Copy link', onclick: async () => {
      const mine = turn;
      const ok = await (async () => navigator.clipboard.writeText(link.value))().then(() => true, () => false); // refused, or a browser without it
      if (mine !== turn) return;
      copied.textContent = ok ? 'Copied.' : 'Your browser didn’t let us copy it. Select it above and copy it.';
    } }), make('button', { type: 'button', className: 'quiet small', textContent: 'Done', onclick: () => { made = null; draw(); $('plans-title').focus({ preventScroll: true }); } }));
    shown.append(make('p', { className: 'name', textContent: 'Your new link' }), link,
      make('p', { className: 'job', textContent: 'You only see it now, so copy it to the other service, as the address it sends to (a POST). Whoever has it can wake this bot, so keep it private.' }), buttons, copied);
    const status = make('p', { className: 'job', role: 'alert' });
    box.append(make('h2', { textContent: 'Wake it from another service' }),
      make('p', { textContent: 'Get a private link for a form, GitHub or anything that can send a webhook. When something arrives, your bot does what you write here and tells you in your direct messages. It doesn’t use its notes or your connected tools for that, and up to 10 a day get through.' }),
      form, status, shown);
    parts = { prompt, button, shown, link, copied, status };
  }
  function draw() {
    if (!parts) return;
    parts.button.disabled = busy;
    parts.status.textContent = said;
    if (parts.link.value !== (made?.url ?? '')) { parts.link.value = made?.url ?? ''; parts.copied.textContent = ''; }
    parts.shown.hidden = !made;
  }

  /** Takes everything away, also what was typed and a link that was shown. */
  function drop() {
    turn++;
    busy = false;
    of = made = parts = null;
    said = '';
    $('plans-links').replaceChildren();
    $('plans-links').hidden = true;
  }
  return {
    drop,
    /** Out of sight, until it is known again whose session this is. */
    hide() { $('plans-links').hidden = true; },
    /** on: whether links can be made here. */
    render(bot, on) {
      if (of !== bot || !on) drop();
      if (!on) return;
      of = bot;
      if (!parts) build($('plans-links'));
      $('plans-links').hidden = false;
      draw();
    },
    busy: () => busy,
    renew: async (id) => { if (await send('/api/hooks/renew', { id })) seeLink(); },
    resume: (id) => send('/api/hooks/resume', { id }),
    pause: (id) => send('/api/triggers/pause', { id, kind: 'hook' }),
    /** A plan that was cancelled: its link is of no use any more. */
    gone(id) { if (made?.id === id) { made = null; draw(); } },
  };
}
