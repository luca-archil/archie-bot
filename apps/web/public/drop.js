// archie's own dropdown, in place of the browser's. It stands in for a <select>: it has value, onchange and disabled, and
// onchange is only called when the person picks something else. The keyboard stays on the button and the list is a listbox,
// so arrows, Home, End, typing to find, Enter, Space, Escape and Tab do what they do in the browser's own.

/** @param {{ window: Window, document: Document }} o  @returns {(title: string, choices: [value: string, text: string, note?: string][], value?: string) => HTMLButtonElement} */
export function createDrop({ window, document }) {
  let open = null; // { el, choices, menu, list, rows, at, watch }: one at a time
  let typed = '';
  let typedAt = 0;
  let made = 0;
  const make = (tag, props = {}, attributes = {}) => {
    const el = Object.assign(document.createElement(tag), props);
    for (const [name, value] of Object.entries(attributes)) el.setAttribute(name, value);
    return el;
  };

  function shut() {
    if (!open) return;
    const { el, menu, watch } = open;
    open = null;
    watch.disconnect();
    menu.remove();
    el.setAttribute('aria-expanded', 'false');
    el.removeAttribute('aria-activedescendant');
    el.removeAttribute('aria-controls'); // the list is gone
  }
  /** Marks the choice that Enter or Tab would pick. scroll: also brings it into sight. */
  function light(at, scroll) {
    open.rows[open.at]?.classList.remove('at');
    open.at = at;
    open.rows[at].classList.add('at');
    open.el.setAttribute('aria-activedescendant', open.rows[at].id);
    if (scroll) open.rows[at].scrollIntoView({ block: 'nearest' });
  }
  /** Under its button, or over it when there is more room there; never past the edge of the screen. Gone when its button is out of sight. */
  function place() {
    const { el, menu, list } = open;
    const box = el.getBoundingClientRect();
    if (!el.isConnected || el.disabled || !box.width || box.bottom < 0 || box.top > window.innerHeight) { shut(); return; }
    const width = Math.min(Math.max(box.width, 240), window.innerWidth - 24);
    const under = window.innerHeight - box.bottom - 18;
    const over = box.top - 18;
    const seen = list.scrollTop;
    Object.assign(menu.style, { width: `${width}px`, height: 'auto' });
    const full = list.scrollHeight + 5; // with its border
    const up = under < Math.min(full, 260) && over > under;
    const height = Math.min(full, 440, up ? over : under);
    Object.assign(menu.style, { height: `${height}px`, left: `${Math.max(12, Math.min(box.left, window.innerWidth - width - 12))}px`, top: `${up ? box.top - height - 6 : box.bottom + 6}px` });
    list.scrollTop = seen;
  }
  function choose(at) {
    const { el, choices } = open;
    const [value] = choices[at];
    shut();
    if (value === el.value) return;
    el.value = value;
    el.onchange?.();
  }
  function show(el, title, choices) {
    shut();
    const list = make('div', { id: `drop-${++made}`, className: 'drop-list' }, { role: 'listbox', 'aria-label': title });
    const rows = choices.map(([value, text, note], i) => {
      const row = make('div', { id: `drop-${made}-${i}`, className: 'drop-row', textContent: note ? '' : text }, { role: 'option', 'aria-selected': String(value === el.value) });
      if (note) {
        const words = make('span', { className: 'drop-words', textContent: text });
        words.append(make('small', { textContent: note }));
        row.append(words);
      }
      row.onclick = () => choose(i);
      row.onpointermove = () => { if (open?.at !== i) light(i); };
      return row;
    });
    list.append(...rows);
    const menu = make('div', { className: 'drop-menu' }, { popover: 'manual' });
    menu.onpointerdown = menu.onmousedown = (e) => e.preventDefault(); // the button keeps the focus
    menu.append(list);
    // Next to its button, so that an open window doesn't shut it out; not in its label, which would press the button again.
    (el.closest('label') ?? el).after(menu);
    menu.showPopover?.();
    const watch = new window.MutationObserver(() => { if (open && (!el.isConnected || el.disabled || !el.getClientRects().length)) shut(); });
    watch.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'open', 'disabled'] });
    open = { el, choices, menu, list, rows, at: 0, watch };
    typed = '';
    el.setAttribute('aria-controls', list.id);
    el.setAttribute('aria-expanded', 'true');
    el.focus({ preventScroll: true }); // Safari doesn't give a pressed button the focus
    place();
    if (open) light(Math.max(0, choices.findIndex(([value]) => value === el.value)), true);
  }
  function find(letter) {
    typed = Date.now() - typedAt < 700 ? typed + letter : letter;
    typedAt = Date.now();
    const at = open.choices.findIndex(([, text]) => text.toLowerCase().startsWith(typed.toLowerCase()));
    if (at >= 0) light(at, true);
  }
  function key(e, el, start) {
    const letter = e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey;
    if (open?.el !== el) {
      if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(e.key)) { e.preventDefault(); start(); } else if (letter) { e.preventDefault(); start(); if (open) find(e.key); }
      return;
    }
    const last = open.rows.length - 1;
    const to = { ArrowDown: Math.min(open.at + 1, last), ArrowUp: Math.max(open.at - 1, 0), Home: 0, End: last, PageDown: Math.min(open.at + 6, last), PageUp: Math.max(open.at - 6, 0) }[e.key];
    if (e.key === 'Tab') { choose(open.at); return; } // picks like Enter, and the browser moves on
    if (to !== undefined) light(to, true);
    else if (e.key === 'Escape') { e.stopPropagation(); shut(); } // only the list closes, not the window it is in
    else if (e.key === 'Enter' || (e.key === ' ' && !(typed && Date.now() - typedAt < 700))) { if (!e.repeat) choose(open.at); }
    else if (letter) find(e.key);
    else return;
    e.preventDefault();
  }
  window.addEventListener('pointerdown', (e) => { if (open && !open.menu.contains(e.target) && !open.el.contains(e.target)) shut(); }, true);
  window.addEventListener('scroll', (e) => { if (open && !open.menu.contains(e.target)) place(); }, true);
  window.addEventListener('resize', () => { if (open) place(); });

  return (title, choices, value = choices[0][0]) => {
    const el = make('button', { type: 'button', className: 'drop', ariaLabel: title, choices }, { role: 'combobox', 'aria-haspopup': 'listbox', 'aria-expanded': 'false' });
    const says = make('span');
    el.append(says);
    let now;
    Object.defineProperty(el, 'value', { get: () => now, set: (to) => { now = String(to); says.textContent = choices.find(([one]) => one === now)?.[1] ?? 'Choose'; } });
    el.value = value;
    const start = () => show(el, title, choices);
    el.onclick = () => { if (open?.el === el) shut(); else start(); };
    el.onkeydown = (e) => key(e, el, start);
    el.onblur = () => { if (open?.el === el) shut(); };
    return el;
  };
}
