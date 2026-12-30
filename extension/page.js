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

/** In the page the person is on: what they selected there, or else what it says. Never what is typed into a field: that is no text of the page. */
export function read(most) {
  const clean = (s) => String(s ?? '').replace(/\r/g, '').replace(/[ \t\u00a0]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  const field = document.activeElement?.matches?.('input, textarea');
  const picked = field ? '' : clean(window.getSelection());
  let text = picked;
  if (!text) {
    const all = clean(document.body?.innerText);
    // The article without the menus around it, if the page says which part that is and it is most of it.
    const main = [...document.querySelectorAll('main, [role=main], article')].map((el) => clean(el.innerText)).reduce((a, b) => (b.length > a.length ? b : a), '');
    text = main.length >= 200 && main.length >= all.length / 4 ? main : all;
  }
  return { title: clean(document.title).slice(0, 200), url: document.location.href, text: text.slice(0, most), ...(picked && { part: true }), ...(text.length > most && { cut: true }) };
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
