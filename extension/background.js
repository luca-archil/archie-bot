// "Send this page to a bot": reads the page in the tab whose button was pressed, opens archie in a new tab and gives it the page there. The person
// picks the bot, reads what is sent and sends it on archie's own page, so the extension has no sign-in, key or token, and sends nothing by itself.
import { addressOf, hand, MOST, read } from './page.js';

const LOADS_MS = 30_000;
const tell = (why) => chrome.tabs.create({ url: chrome.runtime.getURL(`options.html${why ? `?why=${why}` : ''}`) });

/** Once that tab has loaded. False: it was closed, or took too long. */
const loaded = (id) => new Promise((resolve) => {
  const end = (ok) => {
    clearTimeout(timer);
    chrome.tabs.onUpdated.removeListener(changed);
    chrome.tabs.onRemoved.removeListener(closed);
    resolve(ok);
  };
  const changed = (tab, { status }) => { if (tab === id && status === 'complete') end(true); };
  const closed = (tab) => { if (tab === id) end(null); };
  const timer = setTimeout(end, LOADS_MS, false);
  chrome.tabs.onUpdated.addListener(changed);
  chrome.tabs.onRemoved.addListener(closed);
  chrome.tabs.get(id).then(({ status }) => { if (status === 'complete') end(true); }, () => end(null));
});

async function send(tab) {
  const [{ archie }, page] = await Promise.all([
    chrome.storage.local.get('archie'),
    chrome.scripting.executeScript({ target: { tabId: tab.id }, func: read, args: [MOST] }).then(([r]) => r?.result, () => null),
  ]);
  const at = addressOf(archie ?? '');
  if (!at || !await chrome.permissions.contains({ origins: [at.pattern] })) return tell('');
  if (!page?.text || !/^https?:/.test(page.url)) return tell('page');
  const { id } = await chrome.tabs.create({ url: `${at.origin}/`, index: tab.index + 1, openerTabId: tab.id });
  const there = await loaded(id);
  if (there === null) return null; // they closed it
  const taken = there && await chrome.scripting.executeScript({ target: { tabId: id }, func: hand, args: [{ ...page, id: crypto.randomUUID() }, at.origin] }).then(([r]) => r?.result, () => false);
  return taken ? null : tell('archie');
}

chrome.action.onClicked.addListener(send);
chrome.runtime.onInstalled.addListener(({ reason }) => { if (reason === 'install') tell(''); });
