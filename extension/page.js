// What the extension does inside a tab. read() and hand() are put into a page by themselves (chrome.scripting), so each has all it needs in it.

/** The most that is taken from a page: PAGE_CHAT.page in packages/db/src/page-chat.js. */
export const MOST = 30_000;

/** Where archie is, from what somebody typed: { origin, pattern }, or null. Only https, or this computer. */
export function addressOf(typed) {
  const text = String(typed ?? '').trim();
  let url;
  try { url = new URL(/^[a-z]+:\/\//i.test(text) ? text : `https://${text}`); } catch { return null; }
  if (!url.hostname || !(url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)))) return null;
  return { origin: url.origin, pattern: `${url.protocol}//${url.hostname}/*` }; // a permission is for a site, whatever its port
}

/**
 * In the page the person is on: what they selected there, or else what it says. Never what is being written there, in a field or in an editor: that is not the
 * page's. Editors are out of sight for the moment it reads (nothing is painted in between), and the browser leaves out of a text what can't be seen.
 */
export function read(most) {
  const clean = (s) => String(s ?? '').replace(/\r/g, '').replace(/[ \t\u00a0]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  const nothing = { title: '', url: document.location.href, text: '' };
  if (document.designMode === 'on') return nothing; // all of it is an editor
  const editors = ['input', 'textarea', '[contenteditable]:not([contenteditable="false" i])', '[role="textbox" i]', '.CodeMirror', '.cm-editor', '.monaco-editor', '.ace_editor'];
  const inEditor = editors.flatMap((e) => [e, `${e} *`]).join(', ');
  const rule = (which, styles) => { const sheet = new CSSStyleSheet(); sheet.replaceSync(`${which} { ${styles}transition: none !important; animation: none !important; }`); return sheet; };
  const hidden = 'visibility: hidden !important; ';
  // A page's own components have a tree each (a shadow root) that neither a style nor a search from outside gets into. Of one inside an editor, all is that editor's.
  const inside = (el) => ('innerText' in el ? globalThis.chrome?.dom?.openOrClosedShadowRoot?.(el) ?? el.shadowRoot : null); // only an HTML element has one
  const trees = [];
  const add = (root, which) => {
    trees.push({ root, which, sheets: [...root.adoptedStyleSheets] }); // a copy: the list itself is a live one
    for (const el of root.querySelectorAll('*')) { const own = inside(el); if (own) add(own, which === '*' || el.matches(inEditor) ? '*' : inEditor); }
  };
  add(document, inEditor);
  const wear = (styles) => { for (const { root, which, sheets } of trees) root.adoptedStyleSheets = [...sheets, rule(which, styles)]; };
  const states = () => trees.flatMap(({ root, which }) => [...root.querySelectorAll(which)].map((el) => window.getComputedStyle(el).visibility));
  let active = document.activeElement;
  for (let own; (own = active && inside(active)?.activeElement);) active = own;
  const field = active?.matches?.('input, textarea');
  let picked;
  let text;
  try {
    wear(hidden);
    // A page can insist on its own way with an editor. Then nothing is taken from it.
    if (states().some((state) => state !== 'hidden')) return nothing;
    picked = field ? '' : clean(window.getSelection());
    text = picked || whole();
  } finally {
    wear(''); // back in sight at once, also where the page fades it in: an editor that is out of sight when the page is painted loses the cursor
    states();
    for (const { root, sheets } of trees) root.adoptedStyleSheets = sheets;
  }
  const url = new URL(document.location.href);
  url.username = url.password = '';
  return { title: clean(document.title).slice(0, 200), url: url.href, text: text.slice(0, most), ...(picked && { part: true }), ...(text.length > most && { cut: true }) };
  function whole() {
    // Of something that isn't shown at all, innerText is everything in it, also what an editor there holds.
    const shown = (el) => (el?.checkVisibility() ? clean(el.innerText) : '');
    const all = shown(document.body);
    // The article without the menus around it, if the page says which part that is and it is most of it.
    const main = [...document.querySelectorAll('main, [role=main], article')].map(shown).reduce((a, b) => (b.length > a.length ? b : a), '');
    return main.length >= 200 && main.length >= all.length / 4 ? main : all;
  }
}

/** In archie's own tab: gives it the page, until it says that it has it. False: it never did. */
export async function hand(page, origin, ms = 10_000) {
  if (window.location.origin !== origin) return false; // it went elsewhere meanwhile
  let taken = false;
  const heard = ({ source, data }) => { if (source === window && data?.archiePageTaken === page.id) taken = true; };
  window.addEventListener('message', heard);
  for (const until = Date.now() + ms; !taken && Date.now() < until;) {
    window.postMessage({ archiePage: page }, origin);
    await new Promise((r) => { setTimeout(r, 200); });
  }
  window.removeEventListener('message', heard);
  return taken;
}
