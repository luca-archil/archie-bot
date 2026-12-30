import { addressOf } from './page.js';

const $ = (id) => document.getElementById(id);
const WHY = {
  page: 'That page can’t be sent: there is no text on it that the extension may read. PDFs and the browser’s own pages don’t work.',
  archie: 'archie didn’t take the page, so nothing was sent. Check the address below and that your archie is up to date, then press the button on the page again.',
};
const why = WHY[new URLSearchParams(location.search).get('why')];
$('why').textContent = why ?? '';
$('why').hidden = !why;

const { archie = '' } = await chrome.storage.local.get('archie');
let saved = addressOf(archie);
$('archie').value = saved?.origin ?? '';

$('form').onsubmit = async (e) => {
  e.preventDefault();
  const at = addressOf($('archie').value);
  if (!at) { $('said').textContent = 'That isn’t an address archie can be at. It begins with https://.'; return; }
  // The browser asks the person. It has to be the first thing after the press.
  if (!await chrome.permissions.request({ origins: [at.pattern] }).catch(() => false)) { $('said').textContent = 'Not saved: the browser needs your OK to hand pages to that address.'; return; }
  await chrome.storage.local.set({ archie: at.origin });
  if (saved && saved.pattern !== at.pattern) await chrome.permissions.remove({ origins: [saved.pattern] }).catch(() => {});
  saved = at;
  $('archie').value = at.origin;
  $('said').textContent = 'Saved. Go to a page you want to send and press the button at the top of the browser. If you don’t see it, look under the puzzle piece.';
};
