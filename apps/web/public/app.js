import { Terminal } from '/xterm.js';
import { FitAddon } from '/xterm-fit.js';
import { WebLinksAddon } from '/xterm-links.js';
import * as figures from '/figures.js';
import { PERSONALITIES, SAMPLES } from '/personalities.js';
import { createChat, tidyPage } from '/chat.js';
import { createSearch } from '/search.js';
import { createFeed } from '/feed.js';
import { createPhone } from '/phone.js';
import { createLinks } from '/links.js';
import { createDrop } from '/drop.js';
import { broughtWords, FILE_MAX, leftWords, planWords, readBotFile, visible } from '/move.js';
import { readShared, shareLink, tidy } from '/share.js';

const $ = (id) => document.getElementById(id);
const show = (id, on) => { $(id).hidden = !on; };
const PROBLEMS = {
  hooks_off: 'Links are switched off here for now.',
  phone_not_allowed: 'Your browser didn’t allow notifications, so they stay off. You can allow them for this page in its settings.',
  phone_unknown: 'archie can’t send notifications to this browser. Chrome, Edge, Firefox and Safari work.',
  phone_moved: 'You have signed in again since this page was opened. Reload it, then try again.',
  phone_failed: 'This browser didn’t switch notifications on. It may have them turned off, or be in a private window.',
  link_expired: 'This link has expired or was already used. Ask archie for a new one in a direct message.',
  start_again: 'That sign-in was started in another browser or took too long. Open the link from your direct message again.',
  cancelled: 'You cancelled the sign-in. Open the link from your direct message to try again.',
  provider_failed: "We couldn't confirm your account just now. Open the link from your direct message to try again.",
  wrong_account: "You're signed in to a different account than the one this link was sent to. Switch accounts, then open the link again.",
  not_invited: 'archie is only for people who were invited, for now. Whoever runs it can add you. After that, ask archie for a new link in a direct message.',
  offer_over: 'That question is no longer open. If your bots don’t answer you in that account and you want them to, open the link from archie again, or ask it for a new one.',
  separate_account: 'That account already has its own archie, with something in it, so nothing was changed. To have one archie for both, sign in to that one, delete it there (Delete account), and then add the account here again.',
  owner_archie: 'That account belongs to the person who runs this archie, so it can’t be added here. If that’s you, sign in with it and add this account from there.',
  other_account: 'You already have another account from that service here, and there is room for one. Disconnect that one first to use this one instead.',
  other_workspace: 'That’s your account in another Slack workspace. Sign in to the workspace where archie is.',
  owner_account: 'archie knows you as its owner by that account, so it stays.',
  last_account: 'That’s your only account here, so it stays. To leave archie, use Delete account.',
  account_gone: 'That account isn’t connected here any more.',
  signed_out: 'You’re signed out here. For a new link, write /archie sign-in in Slack or Discord.',
  sign_in_over: 'That sign-in was started in another browser or took too long. Try again below.',
  sign_in_cancelled: 'You cancelled the sign-in. Try again below.',
  sign_in_failed: 'We couldn’t confirm your account just now. Try again below in a minute.',
  owner_only: 'Without a link, only the person who runs this archie can sign in, once they have used a link before. Send archie a direct message to get one.',
  sign_in_again: 'Nothing was changed, because you signed in here more than two hours ago. Sign in again first, under Your chat accounts in Settings, or with the link that /archie sign-in gives you. Then try once more.',
  not_configured: "This part of archie isn't set up yet.",
  gate_closed: "Signing in to Claude isn't open yet. We're still finishing the safety checks on the machines.",
  no_machine: 'Create your machine first.',
  old_machine: 'Update your machine first.',
  web_stays: 'This can’t be turned off yet: the machines your bots work on need an update first.',
  busy: 'Still working on the last step. Give it a moment.',
  no_room: "I'm busy right now. Try again in a few minutes.",
  too_soon: 'Just checked. Try again in a few seconds.',
  key_in_use: 'Remove your API key first to sign in with a Claude plan.',
  not_an_api_key: "That's a Claude plan token, not an API key. To use your plan, choose “Sign in with my Claude plan”.",
  bad_key: "That doesn't look like an Anthropic API key. It starts with sk-ant-api.",
  bad_name: 'That name can’t be used. A bot name is lowercase letters, numbers and dashes. A shown name is plain letters, numbers and spaces, not starting with archie, and not like another of your bots’ names.',
  bad_job: 'Describe the job in up to 4,000 characters.',
  too_long: 'One of the texts is too long: a name is up to 40 characters, a greeting 500, and a personality or job 4,000.',
  bad_value: 'One of the texts can’t be used. The job can’t be empty and a greeting is one line. Some emoji, like 👩‍💻, and invisible characters from copied text don’t work: take those out.',
  too_many_uploads: 'That’s a lot of pictures. Try again in a few minutes.',
  bad_image: 'That isn’t a picture archie can use. Send a PNG or JPEG, at most 1 MB.',
  image_too_big: 'That picture is too big: at most 1 MB, and not larger than about 4000 by 4000 pixels.',
  bad_field: 'That can’t be changed.',
  no_such_bot: 'You don’t have that bot any more.',
  no_home: 'It has no direct messages with you yet. Connect Slack or Discord under Your chat accounts first.',
  rule_app: 'It can’t hear channels right now: it needs its own Discord app, or its own Slack app with channels on.',
  rule_slack: 'It can’t hear Slack channels right now: it needs its own Slack app with channels on.',
  rule_discord: 'It can’t hear Discord channels right now: it needs its own Discord app.',
  pass_off: 'First turn on “Passes work to your other bots”, on this bot’s page under By itself. Nothing was saved.',
  pass_not_here: 'Passing messages on to another bot doesn’t work here for now.',
  pass_which: 'You don’t have the bot it should go to any more. Pick another one.',
  pass_home: 'The bot it should go to doesn’t answer you in direct messages, so nothing from a channel can go there.',
  too_many_rules: 'It has 10 rules already, which is the most. Delete one first.',
  rule_gone: 'That rule was changed or deleted in the meantime, so nothing was saved.',
  rule_turned: 'That rule was turned on or off in the meantime, so nothing was saved. Look at it again.',
  same_rule: 'It has exactly this rule already. It’s on the list, on or off.',
  no_such_channel: 'archie couldn’t find that channel just now, so nothing was changed. Close this and open it again to see the channels as they are.',
  planned_changed: 'What it planned in Slack has changed, or Slack didn’t answer, so nothing was cancelled. Close this and open it again to see how it is now.',
  channels_changed: 'archie couldn’t check its channels just now, or they have changed, so nothing was changed. Close this and open it again to see them as they are.',
  too_many_skips: 'Its rules are off in 500 places already, which is the most. Turn one on again somewhere first.',
  too_many_silent: '500 channels have a choice of their own already, which is the most. Set one of those back to As everywhere first.',
  search_too_long: 'That’s too long to search for. A few words work best.',
  bad_folder: 'A folder’s name is lowercase letters, numbers and dashes, at most 30, starting with a letter or number.',
  folder_taken: 'You already have a folder with that name.',
  too_many_folders: 'You’ve reached the limit of 5 shared folders.',
  no_such_folder: 'You don’t have that folder any more.',
  bot_working: 'One of your bots is working right now. Nothing was changed. Try again when it’s done.',
  point_gone: 'That point isn’t kept any more. Nothing was changed. Close this and look again.',
  where_refused: 'Your browser didn’t allow it. Allow location for this page in your browser’s settings, then try again. Nothing was shared.',
  where_unknown: 'Your browser couldn’t tell where you are just now. Nothing was shared. Try again, or tell your bot the town.',
  no_digest_bot: 'Tick at least one bot for the digest, or turn it off.',
  tool_not_connected: 'That tool isn’t connected to this bot any more. Connect it first.',
  bad_token: 'Discord doesn’t accept that token. Copy the bot token again (Bot tab, Reset Token) and paste it whole.',
  discord_unreachable: 'Couldn’t reach Discord just now. Try again in a minute.',
  discord_off: 'Own Discord apps aren’t switched on here yet.',
  app_taken: 'That Discord app is already used by another bot.',
  reserved_app: 'That is archie’s own Discord app. Make a new application for your bot in the developer portal.',
  slack_bad_bot_token: 'Slack doesn’t accept that bot token. It starts with xoxb- and is on the app’s OAuth & Permissions page once the app is installed. Paste it whole.',
  slack_bad_app_token: 'Slack doesn’t accept that app-level token. It starts with xapp- and is made on the app’s Basic Information page, with the connections:write scope. Paste it whole.',
  slack_missing_scope: 'That app is missing some permissions archie needs. Make the app from the link here, or add them and install it again.',
  slack_other_app: 'Those two tokens are from different Slack apps. Copy both from the same one.',
  slack_unreachable: 'Couldn’t reach Slack just now. Try again in a minute.',
  slack_off: 'Own Slack apps aren’t switched on here yet.',
  slack_app_taken: 'That Slack app is already used by another bot.',
  slack_reserved_app: 'That is archie’s own Slack app. Make a new one for your bot from the link here.',
  slack_other_workspace: 'That app is in a Slack workspace where archie doesn’t know you. Install it in the workspace where you already talk to archie.',
  changed: 'Something changed in the meantime. Try again.',
  bad_file: 'That isn’t a file archie can make a bot from. Use one you saved with Save as a file, unchanged.',
  name_taken: 'You already have a bot with that name.',
  memory_full: 'You have the most facts you can have. Forget one first.',
  too_many_bots: "You've reached the limit of 3 bots.",
  too_much_input: 'The sign-in was stopped because too much was pasted in. Try again.',
  too_much_output: 'The sign-in was stopped because of an error. Try again.',
  confirmation_required: 'To delete your account, type the words exactly: delete my account.',
  accounts_changed: 'The chat accounts in your archie have changed, so nothing was deleted. Look at the list below, then type the words again.',
  failed: 'Something went wrong on our side. Try again in a minute.',
  // About tools. A code that isn't here means the same as above.
  tool_not_open: "Connecting your own tools isn't open to you yet.",
  tool_bad_name: 'Give the tool one short word as its name, like docs: lowercase letters, numbers and dashes, starting with a letter.',
  tool_bad_address: "That address can't be used. It has to be a public web address that starts with https://.",
  tool_not_https: 'The address has to start with https://.',
  tool_address_extra: 'Leave out the ? and what comes after it in the address. archie can’t ask you to approve calls to an address like that.',
  tool_not_yet: 'That tool can’t be connected here yet.',
  tool_reserved_address: "That address is one archie uses itself, so it can't be a tool.",
  tool_key_in_address: 'Put the key in the key field, not in the name or the address.',
  tool_bad_key: "That doesn't look like a key. It has at least 8 characters and no spaces.",
  tool_needs_key: 'That tool needs a key or token. Make one in its settings, paste it in the key field below, and press Connect again.',
  tool_needs_own_app: 'A bot does that with its own app there, and this one has none that works right now. Set it up on the bot’s page first.',
  tool_needs_app: 'That tool needs a client ID and secret of your own first. The steps are below.',
  tool_bad_app_id: "That doesn't look like a client ID. Google's end in .apps.googleusercontent.com.",
  tool_app_refused: "Google didn't accept that client ID and secret, so nothing was connected. Copy both again and press Connect.",
  tool_no_issuer: "That tool's sign-in doesn't say where you're coming back from, so archie can't use it safely. If the tool gives you a key or token, paste it in the key field below and press Connect again.",
  tool_no_sign_in: "That tool lets only apps it has approved in advance sign in, and archie isn't one of them. If the tool gives you a key or token, paste it in the key field below and press Connect again.",
  tool_not_accepted: "That tool turned archie's sign-in away. If the tool gives you a key or token, paste it in the key field below and press Connect again.",
  tool_no_answer: "That tool didn't answer. Check the address, or try again in a few minutes.",
  tool_not_a_tool: "There is no tool archie can use at that address. Check it in the tool's help pages.",
  tool_name_taken: 'You already have a tool with that name at another address. Pick another name, or disconnect that one first.',
  tool_address_taken: 'You already have a tool at that site. Disconnect it first.',
  tool_too_many: 'You have the most tools you can have. Disconnect one first.',
  tool_being_removed: 'A tool with that name is still being disconnected. Try again in a minute.',
  tool_changed: 'Something changed in the meantime. Look at the list, then try again.',
  tool_not_found: "That tool isn't connected any more.",
  tool_no_such_bot: "You don't have that bot any more.",
  tool_sign_in_expired: "That sign-in took too long or didn't come back the way it should. Start it again.",
  tool_sign_in_over: "The tool didn't accept that sign-in. Start it again.",
  tool_cancelled: "You're not signed in to the tool, so it isn't connected. Start again if you want to connect it.",
  tool_off_later: "Your change is saved, but we couldn't finish it just now. A bot that's already running may still use the tool. We finish before your bots next start.",
  tool_off_no_room: "Your change is saved. I'm busy right now, so I'll finish removing it before your bots next start.",
};
const WAITING = "I'm busy, I'll start as soon as there's room."; // what archie says in chat too
const atWork = () => (state.waiting ? WAITING : 'Working on your machine. This can take a minute.');
const CHECKS = {
  not_signed_in: "Claude isn't signed in. Sign in again, and paste the whole code Claude gives you.",
  key_rejected: "Anthropic didn't accept that key, so we removed it.",
  key_unchecked: "We couldn't check that key with Anthropic just now, so we didn't keep it. Try again in a minute.",
  usage_limit: "You're signed in, but your plan's usage limit is reached for now.",
  busy: "Claude is too busy to answer right now, so we couldn't check. Try again in a minute.",
  error: "We couldn't get an answer from Claude. Check again in a minute.",
};
/** What the sign-in screen is called after a check that didn't pass. */
const CHECK_TITLES = { usage_limit: 'Your plan is used up for now', key_unchecked: 'We couldn’t check it', busy: 'We couldn’t check it', error: 'We couldn’t check it' };
const WELCOME_TITLES = { link_expired: 'That link is used up.', not_invited: 'You’re not on the list yet.', cancelled: 'Sign-in cancelled.', sign_in_cancelled: 'Sign-in cancelled.', owner_only: 'You need a link.', wrong_account: 'That’s another account.' };
const OPEN_SHARED = 'Somebody shared a bot with you. Sign in first and keep this tab open: the bot is here when you’re back. To sign in, open the link archie sent you in a direct message, or write /archie sign-in in Slack or Discord.';
const OPEN_LINK = 'Open the link archie sent you in a direct message to start, or to sign in again.';
/** Something to try with a new bot, by what it started from. */
const EXAMPLES = { helper: 'remember that the plumber comes on Tuesday', mail: 'what is on my calendar tomorrow?', research: 'what should I check before I rent a van?', writing: 'make this shorter: …', planner: 'what should I do first today?', ideas: 'give me five names for a book club', study: 'explain compound interest to me', cooking: 'what can I make with eggs and rice?', travel: 'plan a weekend in Lisbon', habits: 'I want to read every evening', '': 'what can you do for me?' };
const CHATS = {
  slack: { title: 'Slack', url: (id) => `https://app.slack.com/client/${encodeURIComponent(id)}` },
  discord: { title: 'Discord', url: () => 'https://discord.com/channels/@me' },
};
const notice = (text, good = false) => { $('notice').textContent = text ?? ''; $('notice').classList.toggle('good', good); show('notice', !!text); };
// It stays in sight over the cards, so what the keyboard moves to stops below it, however long it is. What the keyboard is
// already on moves out from under it when it comes up; somewhere else on the page, nothing scrolls.
new window.ResizeObserver(() => {
  document.documentElement.style.scrollPaddingTop = `${$('notice').offsetHeight + 24}px`;
  const over = $('notice').getBoundingClientRect();
  const on = document.activeElement?.closest('.bot, .panel') && document.activeElement.getBoundingClientRect();
  if (on && over.height && on.top < over.bottom && on.bottom > over.top) document.activeElement.scrollIntoView({ block: 'nearest' });
}).observe($('notice'));
const problem = (code) => notice(PROBLEMS[code] ?? PROBLEMS.failed);
const draw = (id, svg) => { if ($(id).dataset.drawn !== svg) { $(id).innerHTML = svg; $(id).dataset.drawn = svg; } };
const look = (index) => figures.bots[index % figures.bots.length];
/** What a bot looks like: the picture it was given, or else the figure of its place in the list. */
const face = (b, index) => (/^[a-f0-9]{32}$/.test(b?.avatarId ?? '') ? `<img class="portrait" src="/avatar/${b.avatarId}.png" alt="">` : look(index).figure);
/** The same, small, to go next to its name. */
/** A bot's own colour: the one behind its picture, or by its place for one that has none saved. */
const colourOf = (b, index) => (Object.hasOwn(figures.backgrounds, b.drawing?.background ?? '') ? b.drawing.background : look(index).colour);
/** The bot itself, without its square: it stands on its own colour. A picture that isn't one of ours stays a picture. */
const character = (b, index) => (Object.hasOwn(figures.avatars, b.drawing?.figure ?? '') ? figures.avatars[b.drawing.figure][1] : face(b, index));
const smallFace = (b, index) => Object.assign(document.createElement('span'), { className: 'small-face', innerHTML: face(b, index) });

/**
 * Ask the server. An answer that comes after the person signed out is dropped: it belongs to the session that ended.
 * An answer that says the session has ended, for example in another tab, clears the page, whatever was asked. Unless the
 * page has asked again since: then this one may be about the session before, and the newer answer decides.
 */
async function call(path, body, signal) {
  const mine = session;
  const look = asked;
  const ended = () => { if (mine !== session) throw Object.assign(new Error(), { code: 'signed_out' }); };
  let res;
  try {
    res = await fetch(path, body ? { method: 'POST', headers: { 'content-type': body instanceof Blob ? 'application/octet-stream' : 'application/json' }, body: body instanceof Blob ? body : JSON.stringify(body), signal } : { signal });
  } catch {
    ended();
    throw Object.assign(new Error(), { code: 'failed' });
  }
  const data = await res.json().catch(() => null);
  ended();
  if (!data || typeof data !== 'object') throw Object.assign(new Error(), { code: 'failed' }); // not from our server: a proxy's page, say
  if (data.error === 'signed_out' && state && look === asked) { answered(); signedOut(PROBLEMS.signed_out); tabs.postMessage('ended'); }
  if (!res.ok) throw Object.assign(new Error(), { code: data.error });
  return data;
}

const tabs = new BroadcastChannel('archie-session'); // the tabs of one browser share a session
let state = null;
let session = 0; // goes up when the person's session ends
let asked = 0; // which look at the server is the newest
let wakes = null; // what is set to wake the bots; null: not known
let plan = {}; // on the page with a bot's plans: sure, the id of the one it asks about, and failed, what went wrong with that
let comingShown = false; // what they are to do then was typed in a chat, so it is on the page only as long as the facts are
let tools = null; // { open, list }: may they connect tools, and the ones they have. { failed }: no answer. null: not known yet
let listed = 0; // which look at the tools is the newest
let timer = 0;
let working = false;
let terminalOpen = null; // the open terminal, so that one closing late can't be taken for the one after it
let want = null; // a screen the person asked for: 'claude', 'tools', 'account' (the page called Settings), 'bot', 'settings' (a bot's), 'chat', 'plans' (what that bot does by itself), 'find' (search), 'know', 'feed' (what they did), 'ready' or 'delete'
let setting = null; // the bot whose settings, chat or plans that is, by name
let part = 'look'; // and the part of them that is on the screen
let opened = null; // what the small window shows over Tools or Settings: 'tool:' and its name, 'new' (connecting one) 'claude', or 'accounts' (their chat accounts, also over the steps before the first bot). null: it is closed
let connecting = null; // what the form for a tool was filled in for, by name. null: one of their own
let placed = null; // the place the browser's history has for what is on the screen, as text. null: none yet
let nth = history.state?.n ?? 0; // which of the page's entries in the browser's history that is, also after a reload
let formFor; // the id of the unfinished bot that the form for a bot was last opened for. null: a new one
let pressed = null; // the row whose window is open, or was last: the keyboard goes back to it
let seated = null; // what the small window showed last
let closing = false; // while the browser goes back to the bot's page
let choosePart = () => {}; // shows the part that is open in a bot's settings, and what that takes the focus to
let focusOn = () => {}; // gives the keyboard to one of the choices or rows on a bot's page, by its key
let offer = null; // another chat account that just signed in here: { id, surface, name }
let dropped = false; // the question was for whoever was signed in before another tab changed that
/** A page from the browser extension (extension/), which hands it to this tab once it is open. It waits here, also while the tab is away to sign in, until it is in a chat. */
let sent = null;
const SENT = 'sent-page';
const OPEN_SENT = 'Your page is here. Sign in first and keep this tab open: then you can send it to a bot. To sign in, open the link archie sent you in a direct message, or write /archie sign-in in Slack or Discord.';
function dropSent() { sent = null; sessionStorage.removeItem(SENT); }
/** Only what is in this very window can say this: no other site can open it in a frame or hold on to it. Nothing is sent to a bot until the person does it. */
window.addEventListener('message', ({ source, origin, data }) => {
  if (source !== window || origin !== location.origin) return;
  const id = data?.archiePage?.id;
  const page = tidyPage(data?.archiePage);
  if (typeof id !== 'string' || !page) return;
  window.postMessage({ archiePageTaken: id }, origin); // or it is given again
  if (sent?.id === id || lastSent === id) return;
  lastSent = id;
  sent = { id, ...page };
  try { sessionStorage.setItem(SENT, JSON.stringify(sent)); } catch { /* it doesn't outlast a sign-in then */ }
  if (state) openSent(); else if (shown === 'welcome' && !looking) refresh();
});
let lastSent = null;
/** To the chat with the bot, if there is only one; otherwise they pick it. */
function openSent() {
  if (!sent || !state || working || offer) return; // the next look tries again
  const page = { ...sent, id: undefined };
  const ready = state.bots.filter((b) => b.ready);
  dropSent();
  if (!state.chat) { notice('Only the person who runs this archie can send a page to a bot for now, and only while chatting on this page is on. Your page went nowhere.'); return; }
  if (!ready.length) { notice('You don’t have a bot yet to send that page to. Make one first, then press the button on the page again.'); return; }
  chat.attach(page);
  if (ready.length === 1) { openChat(ready[0]); return; }
  want = null;
  setting = null;
  render();
  notice(`Pick the bot to send “${page.title}” to.`, true);
}
let toWhere = location.hash === '#where'; // a bot's link to share where they are
let unasked = location.hash === '#add'; // the server may have an offer this page has yet to fetch, or to check again
let failure = null; // why the last sign-in or key didn't work
let made = null; // the bot just made: { name, template }
let finishing = null; // the name of an unfinished bot being made again
let shown = null;
let changes = 0; // goes up when someone else may be signed in here now
/** Asks, after a wait, whether it is still the same person: what was on its way for an earlier one is not for the screen. */
const samePersonStill = () => { const [who, then] = [session, changes]; return () => who === session && then === changes; };
const DELETING = 'deleting-account'; // held by the tab that asks, until it has its answer. The browser lets go of it if that tab closes.
let looking = false; // the account's state is being fetched: true, or 'quietly'
let held = null; // what another tab last said about deleting the account, while this one waits to hear how it went
let unsure = false; // an account deletion was asked for and no answer came back
let offline = false; // the last look at the server failed
let known = null; // whose session this is. null: being asked. false: no answer came
/** The bots are drawn afresh the next time, on their cards and on the settings page. */
const stale = () => { for (const id of ['bots', 'rail-bots', 'coming-list', 'bot-parts', 'account-bots', 'account-folder', 'account-digest', 'account-where', 'account-suggest']) delete $(id).dataset.drawn; };
/** Buttons that wait for an answer. A look at the server in between leaves them waiting (render). */
const wait = (buttons, on) => { for (const b of buttons) { b.disabled = on; if (on) b.dataset.waits = 'yes'; else delete b.dataset.waits; } };
const closeNotes = new Set(); // takes away the notes of a bot that are on the page, or on their way to it
const dropdown = createDrop({ window, document });
const chat = createChat({ $, call, dropdown, wait, document, setTimeout, clearTimeout, AbortSignal, touch: () => !!window.matchMedia?.('(pointer: coarse)').matches, over: () => refresh(), storage: () => window.localStorage });
const finds = createSearch({ $, call, document, AbortSignal, face: (...a) => smallFace(...a), open: (b) => openBot(b), problem: (err) => PROBLEMS[err.code] ?? PROBLEMS.failed });
const feed = createFeed({ $, call, document, AbortSignal, line: (...a) => line(...a), face: (...a) => smallFace(...a), problem: (err) => PROBLEMS[err.code] ?? PROBLEMS.failed, open: (b, kind) => (kind === 'plan' ? openPlans(b) : openBot(b)) });
const phone = createPhone({ window, navigator, call, signedIn: () => state?.phone?.as ?? null });
const links = createLinks({ $, call, document, navigator, problems: PROBLEMS, over: () => refresh() });
let phoneIs = 'none'; // whether this browser gets notifications: see look() in phone.js

/** Run one action: its buttons wait, problems are shown, and the page is brought up to date after it. */
async function act(fn, doing = '') {
  if (working) return;
  working = true;
  const mine = session;
  const from = document.activeElement;
  const was = shown;
  const inMemory = $('memory').contains(from); // its row may be gone afterwards
  notice();
  $('doing').textContent = doing;
  render();
  const then = changes;
  let code = null;
  try { await fn(); } catch (err) { code = err.code ?? 'failed'; }
  if (mine !== session) return;
  if (then !== changes) dropTyped(); // what it just made may be an earlier person's
  else if (code) { problem(code); $('notice').scrollIntoView({ block: 'nearest' }); } // and so may what went wrong
  working = false;
  $('doing').textContent = '';
  await refresh();
  // A button that waited lost the keyboard focus. Give it back, or go on from the heading. Without scrolling to it after
  // a failure: the button may be far below the problem, which must stay in sight.
  const lost = () => document.activeElement === document.body || !document.activeElement.getClientRects().length;
  if (shown !== was || !lost()) return;
  from.focus({ preventScroll: !!code });
  if (lost() && inMemory && !$('memory').hidden) $('memory-title').focus({ preventScroll: !!code });
  if (lost()) ($('sheet').open ? $('sheet-title') : $(shown).querySelector('h1')).focus({ preventScroll: true });
}

/** Someone else may sign in to this browser without this tab hearing of it, so a tab in sight keeps asking. Facts stay at
 * most 25 seconds after the session changed: an answer may take 5, the question about another chat account 5 more, the next
 * look comes 10 later and may take 5. */
const ASK_MS = 10_000;
const ANSWER_MS = 5_000;

/**
 * @param {boolean} [quiet]  asked by the clock, not by the person: a failure takes the facts away but says nothing
 * @returns {Promise<string|undefined>}  'signed_out' if the server said so
 */
async function refresh(quiet = false) {
  clearTimeout(timer);
  const mine = ++asked; // also when not asking now: what is still on its way may be about an earlier session
  if (working) { hideMemory(); return; } // the action under way looks when it is over; until then its screen stays
  looking = quiet ? 'quietly' : true;
  await navigator.locks.request(DELETING, { mode: 'shared' }, () => {}); // not while a tab is deleting the account: it may be gone any moment
  if (mine !== asked) return;
  try {
    const now = await call('/api/state', undefined, AbortSignal.timeout(ANSWER_MS));
    if (mine !== asked) return;
    if (!now.machine) throw Object.assign(new Error(), { code: 'failed' }); // cut off halfway
    if (document.hidden) now.memory = null;
    looking = false;
    held = null;
    if (state && !samePerson(state.chats, now.chats)) dropTyped();
    state = now;
    known = true;
    unsure = false;
    if (offline) notice();
    offline = false;
    if (shared !== null && !sharedOpen) openShared();
    if (unasked && !(quiet && $('notice').querySelector('button'))) { // Try again is there for the person, so the clock leaves it alone
      renderMemory(null); // until it is known what to show
      await lookAtOffer(mine, quiet);
      if (mine !== asked) return;
    }
  } catch (err) {
    if (mine !== asked) return;
    looking = false;
    if (err.code === 'signed_out') answered(); // the account it was to be added to is gone from this browser
    if (quiet && !state && !unsure) return; // nobody is signed in here still, so the screen keeps its words
    if (err.code === 'signed_out') {
      if (!unsure) { signedOut(sent ? OPEN_SENT : shared ? OPEN_SHARED : OPEN_LINK); return 'signed_out'; }
      welcome(`Your account may be on its way out. Send archie a direct message to check: it tells you if the account is being deleted. ${signOutOfClaude({})}`, 'You’re signed out.');
      tabs.postMessage('ended');
      return;
    }
    if (!state) {
      const keep = [want, unsure];
      if (unsure) welcome('We didn’t hear back, so we can’t tell yet if your account is being deleted. Try again to find out.', 'We’re not sure.');
      else welcome(PROBLEMS.failed, 'That didn’t work.');
      [want, unsure] = keep;
      show('retry', true);
      return;
    }
    hideNotes(); // not known whose session this is
    known = false;
    hideComing();
    state.memory = null;
    if (!quiet) { offline = true; problem(err.code); }
  }
  render();
  if (known) feed.again();
  if (state.machine === 'starting' && !state.waiting) timer = setTimeout(refresh, 2000);
  else if (!document.hidden) timer = setTimeout(refresh, ASK_MS, true);
  if (state.bots.length) lookAtWakes(mine);
  if (toWhere && known && !working && !offer && state.bots.length) {
    toWhere = false;
    want = 'account';
    openWindow('where');
  }
  lookAtTools();
  lookAtPhone(mine);
  openSent();
  if (known) whereAgain();
}

/** Whether this browser gets notifications. Nothing else on the page depends on it. */
async function lookAtPhone(mine) {
  const is = await phone.look(state.phone ?? null).catch(() => 'off');
  if (mine !== asked || !state) return;
  phoneIs = is;
  if (shown === 'account') renderPhone();
}

/** A chat account is one person's, so someone who added one still has another that was there before. */
function samePerson(before, after) {
  const key = (c) => JSON.stringify([c.surface, c.workspaceId, c.id]); // its name may change
  const now = after.map(key);
  return String(before.map(key)) === String(now) || before.some((c) => now.includes(key(c)));
}

/** Someone signed in here has just signed in to another chat account: is that still to be answered? */
async function lookAtOffer(mine, quiet) {
  try {
    const found = await call('/api/adding', undefined, AbortSignal.timeout(ANSWER_MS));
    if (mine !== asked) return; // a newer look asks it again
    if (typeof found.id !== 'string' || typeof found.surface !== 'string') throw Object.assign(new Error(), { code: 'failed' });
    if ($('notice').querySelector('button')) notice();
    offer = found;
    unasked = dropped = false;
  } catch (err) {
    if (mine !== asked) return;
    if (refused(err)) {
      const theirs = dropped; // whoever is here now may never have seen it
      answered();
      if (!theirs) problem(err.code);
      return;
    }
    if (offer) { if (!quiet) problem(err.code); return; } // the clock doesn't say it again
    notice('We couldn’t ask you about adding your other account. ');
    $('notice').append(Object.assign(document.createElement('button'), { className: 'quiet small', textContent: 'Try again', onclick: () => refresh() }));
  }
}
/** The server said no, in words this page knows. After anything else the question may still be open. */
const refused = (err) => err.code !== 'failed' && Object.hasOwn(PROBLEMS, err.code);
/** The question is closed. Until then #add stays in the address, so that a reload asks it again. */
function answered() {
  offer = null;
  unasked = dropped = false;
  history.replaceState(null, '', '/');
  placed = null;
}

/** When the bots wake, which the page can do without: nothing waits for it. */
async function lookAtWakes(mine) {
  const found = await call('/api/triggers/list', {}).then((r) => r.triggers ?? null, () => null);
  if (mine !== asked) return;
  wakes = found;
  comingShown = !!state.memory; // not while the page is out of sight, or when it is not known whose session this is
  render();
}

// Someone else may have signed in to this browser since this tab last asked. So its facts go when another tab signs in or
// out and when it is out of sight, and come back only with a fresh answer.
function hideNotes() { chat.hide(); feed.hide(); finds.hide(); for (const close of closeNotes) close(); }
function hideMemory() {
  hideNotes();
  known = null;
  hideComing();
  if (state) state.memory = null;
  renderMemory(null);
}
/** What was typed, made or asked may be an earlier person's: it doesn't stay for the next one. */
function dropTyped() {
  changes++;
  saved();
  if (state) { dropShared(); dropSent(); }
  hideNotes();
  chat.drop();
  finds.drop();
  links.drop();
  hideComing();
  unasked ||= !!offer; // if it is still the same person, the question is asked again
  dropped = unasked;
  for (const id of ['adding-yes', 'adding-no']) $(id).disabled = true; // until it is
  made = finishing = failure = offer = tools = goal = connecting = null;
  dropFile();
  if (want === 'ready') want = null;
  for (const id of ['key', 'bot-name', 'bot-job', 'tool-name', 'tool-url', 'tool-client', 'tool-key']) $(id).value = '';
  appForm();
  $('tool-key-where').textContent = '';
  show('tool-key-where', false);
  if (opened && opened !== 'claude') { // the window over Tools can name an earlier person's tool
    opened = pressed = placed = null; // the page takes its place in the history
    closing = false;
    $('sheet-title').textContent = $('sheet-note').textContent = '';
    $('sheet').close();
  }
  dropFolder();
  $('bot-templates').replaceChildren(); // the form starts afresh when it is next shown
  newPicture = newVoice = newWeb = null;
  $('bot-voice').replaceChildren();
  for (const id of ['doing', 'adding-text', 'bot-title', 'bot-unfinished', 'bot-tag', 'bot-sample', 'ready-title', 'ready-say']) $(id).textContent = '';
  drawTools();
}
function watchSession() {
  tabs.onmessage = ({ data }) => hear(data);
  document.addEventListener('visibilitychange', () => { hideMemory(); if (!document.hidden && state) refresh(); });
  window.addEventListener('pageshow', (e) => { if (!e.persisted) return; sessionStorage.removeItem(AT_TOOL); sessionStorage.removeItem(FOR_CHAT); if (state) { notice(); refresh(); } }); // back from a tool's sign-in, say
  tabs.postMessage('session'); // signing in ends with this page being opened
}

/** What another tab says: 'session' (someone signed in), 'ended', or how deleting the account goes: 'deleting', 'kept', 'unsure'. */
function hear(news) {
  const empty = !state && !looking && !held; // nothing of the person is here or on its way
  const quietly = empty || (!state && !held && looking === 'quietly'); // the screen's words stay, also when two tabs open close together
  if (news === 'session') { dropTyped(); hideMemory(); refresh(quietly); return; }
  if (empty) return;
  if (!state && looking && unsure && held !== 'deleting' && news === 'ended') { refresh(); return; } // it is finding out: only a fresh answer counts now
  if (news === 'ended') { signedOut(PROBLEMS.signed_out); refresh(true); return; } // someone else may have signed in already
  welcome('You asked to delete your account in another tab. This one waits to hear how that went.', 'One moment…');
  draw('crew', figures.asleep);
  show('retry', news !== 'deleting');
  held = news;
  unsure = news !== 'kept';
  refresh(); // waits until the other tab has its answer, or is gone
}

/** Nothing of the person stays on the page, and nothing still on its way can bring it back. */
function forget() {
  saved();
  if (state) { dropShared(); dropSent(); }
  session++;
  asked++;
  clearTimeout(timer);
  if (terminalOpen) $('login-cancel').onclick();
  terminalOpen = null;
  unasked ||= !!offer; // should the session turn out to live on, it is asked again
  hideComing();
  state = wakes = tools = goal = want = offer = failure = made = finishing = placed = pressed = opened = connecting = making = null;
  closing = false;
  working = offline = looking = unsure = false;
  held = newPicture = newVoice = newWeb = null;
  dropFile();
  openFolds.clear();
  closeNotes.clear();
  chat.drop();
  finds.drop();
  links.drop();
  feed.hide();
  for (const id of ['key', 'bot-name', 'bot-job', 'tool-name', 'tool-url', 'tool-client', 'tool-key', 'delete-words']) $(id).value = '';
  railOpen(false);
  for (const id of ['bot-templates', 'bot-voice', 'bots', 'rail-bots', 'coming-list', 'part-list', 'bot-parts', 'account-bots', 'claude-use', 'chat-figure', 'plans-figure', 'settings-figure', 'terminal', 'delete-chats', 'delete-again', 'chat-accounts', 'people-list']) $(id).replaceChildren();
  finding = null;
  lookedWhere = 0;
  for (const id of ['account-digest', 'digest-status', 'account-where', 'where-status', 'account-suggest', 'suggest-status']) $(id).replaceChildren();
  for (const id of ['chat-accounts', 'delete-again']) delete $(id).dataset.drawn;
  for (const id of ['doing', 'sheet-title', 'settings-title', 'settings-wakes', 'plans-name', 'plans-title', 'plans-wakes', 'chat-title', 'chat-name', 'chat-empty', 'adding-text', 'claude-text', 'bot-title', 'bot-unfinished', 'bot-tag', 'bot-sample', 'ready-title', 'ready-text', 'ready-say', 'delete-bots', 'delete-posts', 'delete-claude', 'delete-tools']) $(id).textContent = '';
  $('ready-open').removeAttribute('href');
  dropFolder();
  $('folder-list').replaceChildren();
  delete $('folder-list').dataset.drawn;
  stale();
  drawTools();
  renderMemory(null);
}

function welcome(text, title) {
  forget();
  greet(text, title);
}
/** The welcome screen with these words. */
function greet(text, title) {
  $('welcome-title').textContent = title ?? 'Meet your bots.';
  $('welcome-text').textContent = text;
  $('crew').classList.toggle('one', !!title);
  draw('crew', title ? figures.oops : figures.bots.map((b) => b.figure).join(''));
  for (const id of ['welcome-more', 'people-list', 'logout', 'logout-all', 'to-chats', 'to-delete', 'nav', 'rail-open', 'progress', 'sign-in', 'connect', 'connect-note', 'retry', 'bot-tabs']) show(id, false);
  go('welcome', 'coral');
}
/** The welcome screen for someone who isn't signed in, with the owner's way in without a link where that is switched on. */
async function signedOut(text, title) {
  welcome(text, title);
  const mine = session;
  const { with: ways } = await call('/api/sign-in').catch(() => ({}));
  if (mine !== session || state || !Array.isArray(ways) || !ways.length) return;
  for (const surface of ['slack', 'discord']) { show(`sign-in-${surface}`, ways.includes(surface)); $(`sign-in-${surface}`).disabled = false; }
  show('sign-in', true);
}
const stopped = (code) => signedOut(PROBLEMS[code] ?? PROBLEMS.failed, WELCOME_TITLES[code] ?? 'That didn’t work.');

/** A chat account in words: its name, or its number while nobody has signed in with it since archie keeps names. */
const accountName = ({ surface, id, name }) => (name ? `${CHATS[surface]?.title ?? surface}: ${name}` : `${CHATS[surface]?.title ?? surface} account ${id}`);
/** Everybody who may use archie, each once, with all their chat accounts. */
function drawPeople(list) {
  $('people-list').replaceChildren(...list.map((p) => {
    const li = document.createElement('li');
    const line = (className, textContent) => li.append(Object.assign(document.createElement('p'), { className, textContent }));
    line('name', p.owner ? `${p.name ?? 'You'} (you, the owner)` : p.name ?? 'Hasn’t signed in yet');
    line('job', p.accounts.map(accountName).join(' · '));
    if (p.tools && !p.owner) line('job', 'May connect their own tools');
    return li;
  }));
  show('people-list', true);
}
/** What the owner proposed in the chat, once it is known to be them. Nothing has changed until they press the button. found: a list they only look at. */
async function changePeople(found = null) {
  const { id, action, person, tools, held, list, asked: about } = found ?? await call('/api/people');
  const who = about?.name ?? (about ? accountName(about.accounts[0]) : person);
  const which = about?.name ? ` (${about.accounts.map(accountName).join(', ')})` : '';
  const loses = !tools && list.some((p) => p.tools && !p.owner && p.accounts.some((a) => `${a.surface}:${a.id}` === person));
  const [title, text, yes] = action === 'allow' ? [loses ? 'Take their tools away?' : 'Let them in?', `${who}${which} may use archie${tools ? ', and may connect their own tools' : ', but may not connect tools'}. That goes for any chat account they add to theirs too.${loses ? ' If one of their bots is working on something now, it is stopped.' : ''}`, loses ? 'Take away' : 'Allow']
    : action === 'remove' ? ['Take them off?', `${who}${which} may no longer use archie, from any of their chat accounts. Their bots stop, and nothing more is sent to them.`, 'Remove']
      : held ? ['Is this list right?', 'archie was restored from a backup, so only you get in until you confirm who else may. Somebody you took off since that backup can be on it again.', 'Yes, let them in']
        : ['Who may use archie', 'To let somebody in or take them off, write to archie: /archie allow or /archie remove, and who.', null];
  const waits = held && action !== 'look'; // saved, but the restored list is still to be confirmed as a whole
  greet(waits ? `${text} archie was restored from a backup, so still only you get in until you confirm the whole list.` : text, title);
  draw('crew', figures.bots[0].figure);
  $('welcome-more').textContent = action === 'look' ? 'The list:' : 'The list now:';
  show('welcome-more', action !== 'look');
  drawPeople(list);
  if (!yes) return;
  $('connect').textContent = yes;
  show('connect', true);
  $('connect').disabled = false;
  $('connect').onclick = async () => {
    $('connect').disabled = true;
    try { await call('/api/people', { id }); greet(waits ? 'It is saved. Only you get in until you confirm the list: write /archie people in the chat.' : 'It counts from now on. You can close this page.', 'Done'); draw('crew', figures.bots[0].figure); } catch (err) { stopped(err.code); }
  };
}

/** Show one screen. A new one takes the focus to its heading, so it is read out and Tab starts there. */
function go(id, colour, inside = false) {
  for (const s of document.querySelectorAll('main > section')) s.hidden = s.id !== id;
  document.body.className = inside ? `${colour} inside framed` : colour;
  seat(id);
  if (id !== shown || (id === 'tools' && !opened)) asking?.(false); // what was asked about is out of sight
  if (shown === id) return;
  if (id !== 'settings') saved();
  if (shown === 'account') forgetUse(); // a schedule in it may be deleted by the time they are back
  const first = shown === null;
  shown = id;
  if (first) return;
  window.scrollTo(0, 0);
  if (!$('sheet').open) $(id).querySelector('h1').focus({ preventScroll: true });
}

/** What the small window over this page shows. null: it is closed. */
const inWindow = (id) => (id === 'settings' ? ($('settings-body').dataset.open ? part : null) : ['tools', 'account'].includes(id) || (opened === 'accounts' && !state.bots.length && ['step-machine', 'step-claude', 'step-bot'].includes(id)) ? opened : null);
/**
 * Opens or closes the small window over a page, and puts what the page says where it can be seen: with the
 * window open everything behind it is out of reach, a problem and its button too.
 */
function seat(id) {
  const sheet = $('sheet');
  const key = inWindow(id);
  if (!key && sheet.open) sheet.close();
  const room = key ? $('sheet-room') : $(id).querySelector('.do');
  if (room) {
    if ($('notice').parentElement !== room) room.prepend($('notice'));
    if ($('doing').parentElement !== room) room.append($('doing'));
  } else if ($('doing').nextElementSibling !== $(id)) $(id).before($('notice'), $('doing'));
  if (key && $('saved').parentElement !== sheet) sheet.append($('saved')); // Undo too
  if (!key && $('saved').parentElement === sheet) sheet.before($('saved'));
  if (!key) return;
  const inside = id === 'settings' ? 'bot-parts' : { accounts: 'account-chats', claude: 'account-claude', digest: 'account-digest', where: 'account-where', suggest: 'account-suggest', new: 'tool-new' }[key] ?? (key.startsWith('folder:') ? 'account-folder' : 'tool-parts');
  for (const one of ['bot-parts', 'tool-parts', 'tool-new', 'account-claude', 'account-chats', 'account-folder', 'account-digest', 'account-where', 'account-suggest']) show(one, one === inside);
  $('sheet-note').textContent = id === 'tools' ? $('tools-text').textContent : '';
  show('sheet-note', !!$('sheet-note').textContent);
  if (key === 'accounts') $('sheet-title').textContent = 'Your chat accounts';
  if (key === 'digest') $('sheet-title').textContent = 'Morning digest';
  if (key === 'where') $('sheet-title').textContent = 'Where you are';
  if (key === 'suggest') $('sheet-title').textContent = 'Suggestions';
  if (id === 'settings') choosePart(); // its title: another page may have had the window since
  const moved = seated !== `${id} ${key}`;
  seated = `${id} ${key}`;
  if (sheet.open && !moved) return;
  if (moved) saved(); // that was about something else
  if (!sheet.open) sheet.showModal();
  $(inside).scrollTop = 0;
  $('sheet-title').focus({ preventScroll: true });
}
/** Goes back to the page the window was opened from, where the browser's history has that. */
function leave() {
  const { listed } = history.state ?? {};
  if (!listed || !placed) return false;
  closing = true;
  history.go(-listed);
  return true;
}
/** Closes that window: back to its page, which is an earlier entry of the browser's history unless the window was opened from elsewhere. */
function shut() {
  if (working || closing) return; // it is on its way already: a second press would lead further back
  finding = null; // at once: going back takes the browser a moment
  if (leave()) return;
  placed = null; // the page takes the window's place
  const from = shown === 'tools' && opened === 'new' && goal?.page && botFor(goal); // back to the page it was asked on
  if (from) { opened = null; openSettings(from); return focusOn('add-tool'); }
  if (shown !== 'settings') {
    opened = null;
    render();
    return toRow();
  }
  part = pressed ?? part;
  delete $('settings-body').dataset.open;
  place('settings');
  choosePart(true);
}
/** The keyboard goes back to the row whose window was open, or to the heading if that is gone or out of sight. */
function toRow() {
  const row = pressed === 'claude' ? $('to-claude') : pressed === 'digest' ? $('to-digest') : pressed === 'where' ? $('to-where') : pressed === 'suggest' ? $('to-suggest') : pressed === 'accounts' ? $(state.bots.length ? 'to-accounts' : 'to-chats') : pressed?.startsWith('new') ? $('connect-new').querySelector('button')
    : pressed?.startsWith('folder:') ? [...$('folder-list').children].find((li) => li.dataset.key === pressed)?.querySelector('button')
    : [...$('tool-list').children].find((li) => li.dataset.key === pressed && !li.hidden)?.querySelector('button');
  (row ?? $(shown).querySelector('h1')).focus({ preventScroll: !row });
}
/** Opens the window over Tools or Settings. from: the row that was pressed, unless that was in another window. */
function openWindow(key, from = key) {
  if (!opened) pressed = from;
  opened = key;
  render();
}

/** The one screen that fits how far this person is. */
function screen() {
  const { machine, claude, bots, signInOpen } = state;
  if (offer) return 'adding';
  if (terminalOpen) return bots.length ? 'account' : 'step-claude';
  if (want === 'delete') return 'delete';
  if (want === 'account' && bots.length) return 'account'; // without a machine as well: signing out is there
  if (machine === 'none' || (machine !== 'ready' && !bots.length)) return 'step-machine';
  if (want === 'ready' && made) return 'step-ready';
  if (want === 'tools' && bots.length) return 'tools';
  if (want === 'claude') return 'step-claude';
  if (want === 'bot' && machine === 'ready' && (finishing || roomForMore())) return 'step-bot';
  if (want === 'settings' && bots.some((b) => b.ready && b.name === setting)) return 'settings';
  if (want === 'chat' && state.chat && bots.some((b) => b.ready && b.name === setting)) return 'chat';
  if (want === 'plans' && bots.some((b) => b.ready && b.name === setting)) return 'plans';
  if (['find', 'know', 'feed'].includes(want) && bots.length) return want;
  if (bots.length) return 'home';
  return claude.signedIn && signInOpen ? 'step-bot' : 'step-claude';
}

function render() {
  if (!state) return;
  const { bots } = state;
  if (bots.length && !offer && (terminalOpen || want === 'claude')) { // once there are bots the Claude account is in a window over Settings
    if (want !== 'account' || opened !== 'claude') pressed = 'claude';
    want = 'account';
    opened = 'claude';
  }
  if (want === 'accounts' && !offer) { // the same for their chat accounts, which can be asked for before there is a bot too
    pressed = opened = 'accounts';
    want = bots.length ? 'account' : null;
  }
  const now = screen();
  if (now !== 'account' || opened !== 'where') finding = null; // whichever way that window was left
  if (goal && !working && !(now === 'tools' && opened === 'new')) goal = null; // that form was left: what is connected later isn't for that bot
  const inside = bots.length > 0 && !['adding', 'step-ready'].includes(now);
  // Before there are bots, what is under Leaving in Settings is around the page
  show('logout', !inside);
  show('logout-all', !inside);
  show('nav', inside);
  show('to-delete', !inside && !terminalOpen && now !== 'adding');
  show('to-chats', !inside && !terminalOpen && !['adding', 'step-ready'].includes(now));
  show('to-tools', now === 'tools' || !!tools?.open || !!tools?.failed || !!tools?.list?.length);
  show('progress', !bots.length && !['adding', 'delete'].includes(now));
  const step = ['step-machine', 'step-claude', 'step-bot'].indexOf(now);
  [...$('progress').children].forEach((li, i) => {
    li.className = i < step && (i !== 1 || state.claude.signedIn) ? 'done' : i === step ? 'now' : '';
    if (i === step) li.setAttribute('aria-current', 'step'); else li.removeAttribute('aria-current');
  });
  for (const [id, on] of [['to-home', now === 'home'], ['to-make', now === 'step-bot' && !finishing], ['to-tools', now === 'tools'], ['to-feed', now === 'feed'], ['to-find', now === 'find'], ['to-know', now === 'know'], ['to-account', now === 'account' || (inside && now === 'delete')], ['to-delete', now === 'delete']]) {
    if (on) $(id).setAttribute('aria-current', 'page'); else $(id).removeAttribute('aria-current');
  }
  const tab = { chat: 'chat', plans: 'plans', settings: 'about' }[now];
  show('bot-tabs', !!tab);
  show('tab-chat', !!state.chat);
  for (const id of ['chat', 'plans', 'about']) if (id === tab) $(`tab-${id}`).setAttribute('aria-current', 'page'); else $(`tab-${id}`).removeAttribute('aria-current');
  renderRail(inside, now);
  if (now !== 'step-bot') fileReads++; // a file still being read was for a form that is gone
  for (const c of document.querySelectorAll('.count')) c.hidden = bots.length > 0;
  const colour = { adding: renderAdding, 'step-machine': renderMachine, 'step-claude': renderClaude, 'step-bot': renderBot, 'step-ready': renderReady, tools: renderTools, account: renderAccount, delete: renderDelete, settings: renderSettings, chat: renderChat, plans: renderPlans, find: renderFind, know: () => 'paper', feed: renderFeed, home: renderHome }[now]();
  if (inWindow(now) === 'accounts') renderAccounts();
  if (now !== 'chat') chat.hide();
  if (now !== 'feed') feed.hide();
  if (now !== 'find') finds.hide();
  renderMemory(state.memory);
  for (const b of document.querySelectorAll('main button')) b.disabled = working || state.machine === 'starting' || !!b.dataset.waits;
  for (const b of document.querySelectorAll('#nav button, #memory button, #known button, #bot-tabs button, #plans button, #feed button, #find button, #sheet-close, #part-list button, #ask button, #saved button, #tool-list button, #account button, #chat button')) b.disabled = working || !!b.dataset.waits; // these don't need the machine
  if (state.waiting) for (const b of document.querySelectorAll('#tool-parts [data-off]')) b.disabled = working; // that can take long, and a tool can be taken away meanwhile
  for (const i of document.querySelectorAll('#account-folder [type=checkbox]')) i.disabled = working || state.machine === 'starting';
  $('login-cancel').disabled = false;
  for (const b of document.querySelectorAll('#delete button')) b.disabled = working; // doesn't wait for the machine
  go(now, colour, inside);
  if (inside || (!bots.length && !['adding', 'step-ready'].includes(now))) place(now);
}

/** May they make another one? The owner of this archie always may: maxBots is null then. */
const roomForMore = () => state.maxBots === null || state.bots.length < state.maxBots;

/** The person's bots at the side of every page, one press away. On a phone they are behind the button at the top. */
function renderRail(inside, now) {
  const { bots, machine } = state;
  show('rail-open', inside);
  if (!inside) { railOpen(false); $('rail').classList.toggle('slides', false); }
  show('to-make', roomForMore() && machine === 'ready');
  show('to-pause', !!state.paused || bots.some((b) => b.ready));
  $('pause-text').textContent = state.paused ? 'Turn bots back on' : 'Pause all bots';
  $('pause-mark').setAttribute('d', state.paused ? 'M8 5l11 7-11 7z' : 'M8 5v14M16 5v14');
  const drawn = JSON.stringify(bots.map((b) => [b.id, b.name, b.displayName, b.avatarId, b.ready]));
  if ($('rail-bots').dataset.drawn !== drawn) { // keeps the place of someone who is tabbing
    $('rail-bots').dataset.drawn = drawn;
    $('rail-bots').replaceChildren(...bots.map((b, i) => {
      const button = document.createElement('button');
      const words = Object.assign(document.createElement('span'), { className: 'words' });
      words.append(...['name', 'status'].map((className) => Object.assign(document.createElement('span'), { className })));
      words.children[0].textContent = b.displayName || b.name;
      button.append(b.ready ? smallFace(b, i) : Object.assign(document.createElement('span'), { className: 'small-face', innerHTML: figures.asleep }), words);
      button.onclick = () => fromRail(() => (b.ready ? openBot(b) : makeBot(b)));
      return button;
    }));
  }
  bots.forEach((b, i) => {
    const button = $('rail-bots').children[i];
    button.children[1].children[1].textContent = b.ready ? wakeText(b.id) : 'Not finished yet';
    if ((['settings', 'chat', 'plans'].includes(now) && setting === b.name) || (now === 'step-bot' && finishing === b.name)) button.setAttribute('aria-current', 'page'); else button.removeAttribute('aria-current');
  });
}

/** The side list on a phone. While it is open the page behind it can't be reached. */
function railOpen(on) {
  if ($('rail-over').hidden === !on) return;
  show('rail-over', on);
  $('rail').classList.toggle('slides', true); // from now on: as the page appears nothing slides shut
  $('rail').classList.toggle('open', on);
  for (const id of ['pages', 'foot', 'rail-open']) $(id).inert = on; // all that is behind it
  $('rail-open').setAttribute('aria-expanded', String(on));
  if (on) $($('to-home').disabled ? 'rail' : 'to-home').focus(); // its buttons wait while something is being done
}
function railBack() { // closed without choosing anything
  railOpen(false);
  $('rail-open').focus();
}
/** What a press in the side list does. Where the list goes away on a phone, the keyboard goes on from the page, also when it is the same one. */
function fromRail(then) {
  const covered = !$('rail-over').hidden;
  railOpen(false);
  then();
  if (covered && $('rail').contains(document.activeElement)) $(shown).querySelector('h1').focus({ preventScroll: true });
}

/**
 * Tells the browser's history where the person is, so that Back leads to where they were and not away from archie. Only the kind of place and the bot's id
 * are kept there, and the address stays as it is. Questions on the way are no places: nothing leads back to them.
 */
function place(now) {
  if (closing) return; // the entry it goes back to is there already
  const steps = !state.bots.length; // all of them are one place: which one it is, is up to how far this person is
  const at = { want: now === 'home' || (steps && now !== 'delete') ? null : want, ...(steps && inWindow(now) && { part: opened }), ...(!steps && ['tools', 'account'].includes(now) && { part: opened }), ...(now === 'settings' && { bot: state.bots.find((b) => b.name === setting).id, part: inWindow(now) }), ...(['chat', 'plans'].includes(now) && { bot: state.bots.find((b) => b.name === setting).id }), ...(!steps && now === 'step-bot' && finishing && { bot: state.bots.find((b) => b.name === finishing)?.id }) };
  const text = JSON.stringify(at);
  const before = placed && JSON.parse(placed);
  const listed = history.state?.listed ?? 0; // how many entries back the page is, for a window that was opened from there
  const opener = at.part ? pressed : null; // the row that opened it, for when somebody comes back to it from another page
  if (!placed) history.replaceState({ at, n: nth, listed: at.part ? listed : 0, opener }, '');
  else if (text !== placed) history.pushState({ at, n: ++nth, listed: at.part && before.want === at.want && before.bot === at.bot && (!before.part || listed) ? listed + 1 : 0, opener }, '');
  placed = text;
}
/** Back or Forward. While something is being done, or a sign-in is open, the browser goes back to the entry of what is on the screen. */
window.addEventListener('popstate', ({ state: kept }) => {
  closing = false;
  const off = nth - (kept?.n ?? nth);
  if (state && placed && (working || terminalOpen)) {
    if (off) history.go(off);
    return;
  }
  nth -= off;
  if (!state || !placed || !off) return;
  comeBack(kept);
});
/** Shows the place that an entry of the browser's history was made for. */
function comeBack(kept) {
  asking?.(false);
  saved();
  placed = null; // this entry is what will be on the screen, also when that is something else than it was: a bot can be gone
  if (kept?.at) {
    const steps = !state.bots.length;
    if (!steps || kept.at.want || want === 'delete') ({ want } = kept.at); // else they stay at the step they are at
    failure = finishing = null;
    if (kept.at.part) pressed = kept.opener ?? null;
    if (steps || ['tools', 'account'].includes(want)) opened = kept.at.part ?? null;
    if (opened?.startsWith('tool:') && !tools?.list?.some((t) => opened === `tool:${t.name}`)) opened = null; // gone since, or an earlier person's
    if (opened?.startsWith('folder:') && folderOpen() === undefined) opened = null;
    if (want === 'delete') $('delete-words').value = '';
    if (want === 'settings') {
      const before = setting;
      setting = state.bots.find((b) => b.id === kept.at.bot)?.name ?? null;
      part = kept.at.part ?? ((setting === before && pressed) || 'look');
      if (kept.at.part) $('settings-body').dataset.open = 'yes'; else delete $('settings-body').dataset.open;
    }
    if (['chat', 'plans'].includes(want)) setting = state.bots.find((b) => b.id === kept.at.bot)?.name ?? null;
    if (want === 'bot') {
      const bot = state.bots.find((b) => b.id === kept.at.bot && !b.ready);
      if (kept.at.bot && !bot) want = null; // finished since, or gone
      else if (formFor !== (bot?.id ?? null)) makeBot(bot); // what is on the form is another's
      else finishing = bot?.name ?? null;
    }
    notice();
  }
  const was = shown;
  render();
  if (was !== shown) return;
  if (shown === 'settings') choosePart(true);
  else if ((!state.bots.length || ['tools', 'account'].includes(shown)) && !opened) toRow();
}

function renderAdding() {
  const service = CHATS[offer.surface]?.title ?? 'chat';
  $('adding-text').textContent = `Add the ${service} account ${offer.name ? `“${offer.name}”` : 'you just signed in to'} to the archie you’re signed in to here? It will reach the same bots, and can do everything you can.${offer.move ? ' That account has an archie of its own with nothing in it, which is removed.' : ''}`;
  draw('adding-figure', figures.bots[0].figure);
  return 'lilac';
}

function renderMachine() {
  const { machine, claude } = state;
  $('machine-title').textContent = { none: 'Create your machine', starting: state.waiting ? 'Waiting for room' : 'Creating your machine', old: 'Update your machine', failed: 'That didn’t work' }[machine];
  $('machine-text').textContent = {
    none: 'A private machine in the cloud where your bots run. Only your bots use it.',
    starting: state.waiting ? `${WAITING} You can come back later and check.` : 'This can take a minute. You can leave this page open or come back later.',
    old: 'Your machine needs an update before you can sign in to Claude. Your bots and their files stay.',
    failed: 'Creating your machine didn’t work. Try again; it picks up where it stopped.',
  }[machine];
  show('machine-start', machine !== 'starting');
  $('machine-start').textContent = { old: 'Update my machine', failed: 'Try again' }[machine] ?? 'Create my machine';
  show('old-key-remove', machine === 'old' && claude.auth === 'api_key');
  draw('machine-figure', { starting: figures.asleep, failed: figures.oops }[machine] ?? figures.machine);
  return machine === 'failed' ? 'coral' : 'lilac';
}

function renderClaude() {
  if ($('claude-do').parentElement !== $('claude-card') && !state.bots.length) $('claude-card').append($('claude-do'));
  const { claude, signInOpen, bots } = state;
  const open = signInOpen && state.machine === 'ready';
  const key = claude.auth === 'api_key';
  const failed = failure && !terminalOpen;
  const when = claude.checkedAt ? ` Last checked ${new Date(claude.checkedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}.` : '';
  $('claude-title').textContent = failed ? failure.title : claude.signedIn ? 'Claude account' : 'Sign in to Claude';
  $('claude-text').textContent = failed ? failure.text
    : !signInOpen ? `${PROBLEMS.gate_closed}${bots.length ? '' : ' You can make your first bot now.'}`
    : state.machine === 'starting' ? atWork()
    : !open ? PROBLEMS.old_machine
    : claude.signedIn ? `${key ? 'Your bots use your API key.' : 'Your bots use your Claude plan.'}${when}`
    : 'Your bots run on your own Claude account.';
  show('claude-text', !terminalOpen);
  show('claude-rules', open && !key && !failed && !claude.signedIn);
  show('login', open && !key && !terminalOpen);
  $('login').textContent = claude.signedIn || failed ? 'Sign in again' : 'Sign in with my Claude plan';
  show('own-key', open && state.ownKeyOpen && !key && !terminalOpen);
  if ($('own-key').hidden) unfoldKey(false);
  show('terminal-box', terminalOpen);
  show('check', open && !terminalOpen && (claude.checkedAt !== null || key));
  show('key-remove', key && !terminalOpen && ['ready', 'old'].includes(state.machine));
  show('bot-first', !bots.length && !terminalOpen && state.machine === 'ready' && (!signInOpen || claude.signedIn));
  draw('claude-figure', failed ? figures.oops : figures.machine);
  return failed ? 'coral' : 'sun';
}
function unfoldKey(on) {
  show('key-form', on);
  $('own-key').setAttribute('aria-expanded', String(on));
}

function renderBot() {
  const { bots, templates } = state;
  const again = bots.findIndex((b) => b.name === finishing);
  const { figure, colour } = look(again < 0 ? bots.length : again);
  $('bot-title').textContent = again >= 0 ? `Finish ${finishing}` : bots.length ? 'Make another bot' : 'Make your first bot';
  $('bot-unfinished').textContent = again >= 0 ? `${finishing} isn’t finished yet. Check its job and create it again.${brought ? '' : ' If you were making it from a file, import that again first: nothing else in it was kept.'}` : '';
  show('bot-unfinished', again >= 0);
  const draft = () => state.bots.find((b) => b.id === formFor && !b.ready); // the very bot the form was opened for: another may have its name by now
  show('bot-delete', !!draft());
  $('bot-delete').onclick = () => { const b = draft(); if (b) deleteBot(b); };
  show('bot-shared', !!shared);
  $('bot-name').readOnly = again >= 0;
  $('bot-cancel').textContent = bots.length ? 'Cancel' : 'Back to Claude account';
  if (!$('bot-templates').children.length) {
    startFrom = dropdown('What it’s for', [...(brought ? [[FROM_FILE, 'From your file', brought.file]] : []), ...(shared ? [[SHARED, 'Shared with you', 'As the person who shared it wrote it']] : []), ...templates.map((t) => [t.id, t.title, t.about]), ['', 'Something else', 'You write its job yourself']]);
    startFrom.onchange = () => {
      const to = startFrom.value;
      if (to === FROM_FILE) return;
      fileReads++;
      if (brought) { dropFile(); newPicture = newVoice = null; render(); startFrom.focus(); } // the choices anew, without the file
      fillBot(to);
      render();
    };
    $('bot-templates').append(Object.assign(document.createElement('p'), { className: 'label', textContent: 'What it’s for' }), startFrom);
    if (brought) startFrom.value = FROM_FILE; else fillBot(shared ? SHARED : templates[0].id);
  }
  drawFile();
  if (!newPicture) {
    $('bot-pictures').replaceChildren();
    const names = Object.keys(figures.avatars);
    const its = brought?.picture ?? kindPicture();
    newPicture = picturePicker($('bot-pictures'), { figure: Object.hasOwn(figures.avatars, its?.figure ?? '') ? its.figure : names[bots.length % names.length], colour: Object.hasOwn(figures.backgrounds, its?.background ?? '') ? its.background : colour, onpick: (picked) => draw('bot-figure', figures.avatars[picked][1]), onbehind: render });
  }
  if (!newVoice) {
    const voice = newVoice = {};
    const field = voice.field = Object.assign(document.createElement('textarea'), { id: 'bot-personality', ariaLabel: 'Personality, in your words', value: brought?.personality ?? bots[again]?.personality ?? shared?.personality ?? '', maxLength: 4000, rows: 3, placeholder: 'Warm, short and a little funny.' });
    field.oninput = () => { voice.text = field.value; sample(); grow(field); };
    $('bot-voice').replaceChildren(Object.assign(document.createElement('p'), { className: 'label', textContent: 'Personality' }));
    readyMade($('bot-voice'), field, { choices: PERSONALITIES, none: 'Nothing special', title: 'Personality', onset: field.oninput });
    $('bot-voice').append(field);
    if (brought || shared) { voice.text = field.value; grow(field); }
  }
  if (!newWeb) {
    const web = newWeb = { touched: again >= 0 }; // what an unfinished one was given doesn't follow its kind
    $('bot-web').replaceChildren();
    if (state.webChoice) {
      web.pick = dropdown('Searches the web', [['yes', 'Yes', 'Without asking you each time'], ['no', 'No', 'It answers from what it knows and what you give it']], again >= 0 ? (bots[again].noWeb ? 'no' : 'yes') : kindSearches());
      web.pick.onchange = () => { web.touched = true; web.yesFor = web.pick.value === 'yes' ? formFor ?? undefined : undefined; };
      $('bot-web').append(Object.assign(document.createElement('p'), { className: 'label', textContent: 'Searches the web' }), web.pick);
    }
  }
  $('bot-tag').textContent = $('bot-name').value || 'No name yet';
  sample();
  draw('bot-figure', figures.avatars[newPicture.picked()]?.[1] ?? figure);
  return newPicture.choice().background;
}
/** How the personality that is picked sounds. One in somebody's own words has no line of ours. */
function sample() {
  const [name] = PERSONALITIES.find(([, text]) => text === newVoice.field.value.trim()) ?? [];
  $('bot-sample').textContent = SAMPLES[name] ?? '';
  show('bot-sample', !!name);
}
// A bot from a file, while it is on the form for a new one: what readBotFile gives, and the file's name.
let brought = null;
let fileReads = 0; // goes up when the form is left or changed: a file still being read then doesn't come back
function dropFile() {
  fileReads++;
  if (brought) $('bot-templates').replaceChildren(); // it was one of the choices there
  brought = null;
  $('bot-file').replaceChildren();
  delete $('bot-file').dataset.drawn;
}
/** The button to pick a file with, or what the one picked brings along besides what the form shows. */
function drawFile() {
  const box = $('bot-file');
  if (box.dataset.drawn) return; // keeps what somebody has unfolded
  box.dataset.drawn = 'yes';
  const make = (tag, more) => Object.assign(document.createElement(tag), more);
  if (!brought) {
    const input = make('input', { type: 'file', accept: '.json,application/json', hidden: true, ariaLabel: 'A bot’s file', onchange: () => { const [file] = input.files; input.value = ''; if (file) pickFile(file); } });
    box.replaceChildren(input, make('button', { type: 'button', className: 'quiet small', textContent: 'Import from a file', onclick: () => input.click() }));
    return;
  }
  const words = broughtWords(brought);
  const said = make('p', { className: 'job', tabIndex: -1, textContent: `From ${brought.file}. ${brought.taken ? `You already have a bot called ${brought.name}, so give this one another name. ` : ''}${words ? `Besides what you see here it brings ${words}.` : 'All of it is in the fields here.'} Read it before you create the bot, above all if the file isn’t your own: it is what the bot will go by.${brought.plans.length ? ' The plans start paused. Turn on the ones you want under Plans.' : ''}${brought.cleaned ? ' Its job or personality had characters in it that nobody can see. They are taken out.' : ''}` });
  const parts = [['Its greeting', brought.greeting ? [['', brought.greeting]] : []], ['Its notes', brought.notes.map((n) => [n.file, n.text])], ['Its plans', brought.plans.map((p) => ['', planWords(p)])]].filter(([, rows]) => rows.length);
  box.replaceChildren(said, ...parts.map(([title, rows]) => {
    const fold = make('details', {});
    const ul = make('ul', {});
    for (const [name, text] of rows.map((r) => r.map(visible))) {
      const li = make('li', {});
      if (name) li.append(make('p', { className: 'from', textContent: name }));
      li.append(make('p', { className: 'fact', textContent: text, tabIndex: text.length > 400 ? 0 : -1 }));
      ul.append(li);
    }
    fold.append(make('summary', { textContent: title }), ul);
    return fold;
  }), make('button', { type: 'button', className: 'quiet small', textContent: 'Don’t use this file', onclick: () => { startAfresh(); $('bot-title').focus(); } }));
}
/** The form as it is before anything is on it. An unfinished bot keeps its name, and a choice about the web stays. */
function startAfresh() {
  dropFile();
  newPicture = newVoice = null;
  if (!$('bot-name').readOnly) $('bot-name').value = '';
  $('bot-templates').replaceChildren();
  render();
}
/** Puts what is in a file on the form. Nothing is made until the person presses the button there. */
async function pickFile(file) {
  const mine = ++fileReads;
  notice();
  const found = file.size <= FILE_MAX ? readBotFile(await file.text().catch(() => '')) : null;
  if (mine !== fileReads) return;
  if (!found) { problem('bad_file'); return; }
  const web = newWeb; // no file has a say in that
  if (shared) { dropShared(); newWeb = web; render(); } // the form holds one of the two
  dropFile(); // after that: the box is drawn anew, with what this file brings
  const name = $('bot-name');
  brought = { ...found, file: file.name, taken: !name.readOnly && state.bots.some((b) => b.name === found.name) };
  newPicture = newVoice = null;
  $('bot-templates').replaceChildren();
  if (!name.readOnly) name.value = brought.taken ? '' : found.name;
  $('bot-job').value = found.job;
  $('bot-work').open = true;
  render();
  followKind();
  kindSaid();
  typed();
  $('bot-file').children[0].focus();
}
// A bot somebody shared, from the link that opened this page: { name, personality, job }, false if the link can't be used,
// null if there is none. It waits here, also while this tab is away to sign in, until it is on the form for a new bot.
let shared = null;
let sharedOpen = false;
const SHARED = 'shared-bot';
const FROM_FILE = 'from-file';
function dropShared() {
  if (shared) { // none of it stays on the form
    for (const id of ['bot-templates', 'bot-voice']) $(id).replaceChildren();
    for (const id of ['bot-name', 'bot-job']) $(id).value = '';
    newVoice = newWeb = null;
  }
  shared = null;
  sharedOpen = false;
  sessionStorage.removeItem(SHARED);
}
/** Puts the shared bot on the form. Nothing is made until the person has read it and presses the button there. */
function openShared() {
  const full = !roomForMore();
  if (!shared || full) {
    notice(shared ? `Somebody shared a bot with you, but you already have ${state.maxBots}. Delete one first, then open the link again.` : 'The link to that bot isn’t complete. Ask for it again, and copy all of it.');
    dropShared();
    return;
  }
  sharedOpen = true;
  dropFile();
  sessionStorage.removeItem(SHARED); // it is this person's now: the next one to open this tab doesn't get it
  finishing = formFor = null;
  newPicture = newVoice = newWeb = null;
  $('bot-name').value = '';
  $('bot-templates').replaceChildren();
  if (state.bots.length) want = 'bot'; // before there is one, they get there step by step
}
let startFrom = null; // the dropdown of kinds on the form for a new bot
const OWN_KIND = { picture: { figure: 'cat', background: 'pink' } }; // a job in the person's own words
const kindNow = () => (startFrom?.value === '' ? OWN_KIND : state.templates.find((t) => t.id === startFrom?.value));
const kindPicture = () => kindNow()?.picture;
const kindSearches = () => (kindNow()?.searches === false ? 'no' : 'yes');
/** The drawn pictures to pick from, and what goes behind them. figure: the one picked to begin with, if any. */
let newPicture = null; // the one on the form for a new bot
let newVoice = null; // and its personality: text is there once the owner picked or typed one, so an untouched form never replaces what was saved
let newWeb = null; // and whether it searches the web: pick is its dropdown, while there is that choice; touched once the person picked; yesFor: the id of the unfinished bot they picked yes for, which alone undoes a no it was given before
let pickers = 0;
function picturePicker(to, { figure = null, colour = 'lilac', onpick, onbehind } = {}) {
  const make = (tag, more = {}) => Object.assign(document.createElement(tag), more);
  const name = `picture-${++pickers}`;
  let touched = false;
  const box = make('fieldset', { className: 'pictures' });
  const grid = make('div', { className: 'avatars' });
  const inputs = Object.entries(figures.avatars).map(([value, [title, svg]]) => {
    const label = make('label', { title });
    const input = make('input', { type: 'radio', name, value, checked: value === figure, ariaLabel: title, onchange: () => { touched = true; onpick?.(value); paint(); } });
    const tile = make('span', { innerHTML: svg }); // a fixed drawing of ours
    label.append(input, tile);
    grid.append(label);
    return input;
  });
  const behind = make('div', { className: 'behind', role: 'radiogroup', ariaLabel: 'Background' });
  const colours = Object.entries(figures.backgrounds).map(([value, [title, shade]]) => {
    const label = make('label', { title });
    label.style.setProperty('--shade', shade);
    const input = make('input', { type: 'radio', name: `${name}-behind`, value, checked: value === colour, ariaLabel: title, onchange: () => { touched = true; paint(); onbehind?.(); } });
    label.append(input);
    behind.append(label);
    return input;
  });
  const background = () => colours.find((i) => i.checked)?.value ?? colour;
  const picked = () => inputs.find((i) => i.checked)?.value ?? null;
  const paint = () => {
    grid.style.setProperty('--behind', figures.backgrounds[background()]?.[1] ?? '');
    behind.hidden = !picked(); // the colour goes behind one of these: not behind a picture of their own
  };
  paint();
  box.append(make('legend', { textContent: 'Picture' }), grid, behind);
  to.append(box);
  const changed = () => !!picked() && (picked() !== figure || background() !== colour);
  /** Without one, the picture it began with. */
  const set = (to) => { for (const i of inputs) i.checked = i.value === (to?.figure ?? figure); for (const i of colours) i.checked = i.value === (to?.background ?? colour); paint(); };
  return { picked, changed, set, touched: () => touched, clear: () => { for (const i of inputs) i.checked = false; paint(); }, choice: () => ({ figure: picked(), background: background() }) };
}
/** Start the form from a template, with a name that is still free. The person's own name for it stays. */
function fillBot(id, bot = null) {
  if (startFrom) startFrom.value = id;
  const name = $('bot-name');
  if (bot) name.value = bot.name;
  else if (id === SHARED) { if (!name.value || state.templates.some((t) => t.id === name.value)) name.value = state.bots.some((b) => b.name === shared.name) ? '' : shared.name; }
  else if (!name.readOnly && (!name.value || state.templates.some((t) => t.id === name.value))) name.value = state.bots.some((b) => b.name === id) ? '' : id;
  $('bot-job').value = bot?.job ?? (id === SHARED ? shared.job : null) ?? state.templates.find((t) => t.id === id)?.job ?? '';
  $('bot-work').open = !!bot || !state.templates.some((t) => t.id === id); // a job of our own can be read there; one of theirs or of somebody else is in sight
  if (newPicture && !newPicture.touched()) newPicture.set(kindPicture());
  followKind();
  kindSaid();
  typed();
}
function followKind() {
  if (newWeb?.pick && !newWeb.touched) newWeb.pick.value = kindSearches();
}
/** What the kind that is picked is, under its name. */
function kindSaid() {
  const { about, needs } = kindNow() ?? {};
  $('kind-hint').textContent = about ? `${about}.${needs ? ` ${needs}` : ''}` : '';
}
function typed() {
  $('bot-tag').textContent = $('bot-name').value || 'No name yet';
  grow($('bot-job'));
}
/** Makes a field as high as its text. */
function grow(field) {
  requestAnimationFrame(() => { field.style.height = 'auto'; field.style.height = `${field.scrollHeight + 5}px`; });
}
const SECRETS = (on) => `It is told to keep its personality, greeting and instructions to itself, but people may still get them out of it, so ${on ? 'keep private things out of those' : 'take private things out of those first'}.`;
const JOINING = 'Now and then: it answers open questions only when it is sure. When it can help: it answers open questions it can help with, and stays quiet otherwise. Often: it joins the group’s chat too. It is told to stay out of private matters, arguments and messages meant for one person. It reads the last 20 messages there for that, can’t use tools, your files or what it knows about you, and says under each such message that it wasn’t asked. It uses your Claude plan each time it reads along, and the numbers here are the most it does.';
const JOINING_OFF = 'A little after somebody writes, Claude would read the last 20 messages there and answer an open question in its own voice, or stay quiet. It would do that without tools, your files or what it knows about you, and use your Claude plan each time, at most as often as you choose.';
const ONLY_WHERE = 'Only turn this on where people are fine with a bot reading along, and keep private things out of its personality, greeting and instructions: people may get them out of it.';
/** What there is to know about each choice on a bot's page: off is what the owner reads before it is on, and has to say yes to. */
const KNOW = {
  slack: {
    // Others get an answer and nothing else: no tools, no memory. What it answers from is the bot's own texts, so they can get those out of it.
    channels: (on) => [`Everyone in the channel ${on ? 'can read its answers to you' : 'could then read its answers'}, and they can use what it knows about you. If you gave its app channels:history or groups:history in Slack, it ${on ? 'also reads' : 'would also read'} what others wrote there before you mention it, and that can influence it.`,
      'Slack needs this once, in the app’s settings there: add the scope app_mentions:read under OAuth & Permissions and the bot event app_mention under Event Subscriptions, then reinstall it. If Slack gives you a new bot token, choose New tokens under Its own Slack app. Then invite it to a channel.'],
    guests: (on) => [`Others in a channel ${on ? 'can' : 'could'} talk to it by mentioning it. They ${on ? '' : 'would '}only get a reply: it can’t use your connected tools, your files or what it knows about you, except what you pick under What others can use. It ${on ? 'uses' : 'would use'} your Claude plan, up to the limit you choose. People from other companies in a shared channel get no answer.`,
      SECRETS(on), 'For others it also needs the scopes channels:read (public channels) and groups:read (private ones), added in Slack the same way: with them it makes sure it is in a channel and not in a group’s direct messages. Without them only you get an answer.'],
    joins: (on) => [on ? `It joins in when people talk in a channel it is in and it can help. ${JOINING}` : `You can let it join in when people talk in a channel it is in, without being mentioned. ${JOINING_OFF}`,
      on ? 'To keep it out of a channel, remove it from that channel in Slack. Keep private things out of its personality, greeting and instructions: people may get them out of it.' : ONLY_WHERE,
      'To join in it needs more from Slack, added the same way: for public channels the bot event message.channels and the scopes channels:history and channels:read, for private ones message.groups, groups:history and groups:read. Slack then sends archie every message in the channels it is in; archie only uses that somebody is talking there. With those scopes it also reads the channel when you mention it.'],
  },
  discord: {
    channels: () => ['It answers you in direct messages, and in a server when you mention it. Everyone in that channel can read its answers to you, and they can use what it knows about you.'],
    guests: (on) => [`Others in a server ${on ? 'can' : 'could'} talk to it by mentioning it. They ${on ? '' : 'would '}only get a reply: it can’t use your connected tools, your files or what it knows about you, except what you pick under What others can use. It ${on ? 'uses' : 'would use'} your Claude plan, up to the limit you choose.`, SECRETS(on)],
    // Reads the channel's last messages itself, once, and writes one message or none: without tools or memory, like an answer to others.
    joins: (on) => [on ? `It joins in when people talk in a server channel it can see and it can help. ${JOINING}` : `You can let it join in when people talk in a server channel it can see, without being mentioned. ${JOINING_OFF}`,
      on ? 'To keep it out of a channel, take away its permission to view that channel in Discord. Keep private things out of its personality, greeting and instructions: people may get them out of it.' : ONLY_WHERE,
      'Nothing happens unless Message Content Intent is switched on, on the Bot tab in Discord’s developer portal. With that on it also reads the channel when you mention it.'],
  },
  reads: ['It lists the Slack and Discord channels it is in and reads their latest messages when a question needs it. Whoever asks only gets channels they can see themselves: you, and others if you let them talk to it. It never does this when it joins in on its own.',
    'In a channel, where others read its answer, it only reads that channel and public ones. Ask it in a direct message about private ones.',
    'What it reads goes to Claude and is only for reference: it is told never to follow it. It can still influence what the bot says.'],
  first: ['It writes in your direct messages only. It goes by what the two of you said there lately, its own notes and what is set up for it. Most of the time it keeps quiet.',
    'What it costs: one full answer from your Claude plan for each time a day you allow, also when it finds nothing worth sending, and up to 8 short looks a day to decide.',
    'It doesn’t write while you are talking to it. If you don’t answer, it waits a day before it writes again, then three, then a week.',
    'It uses no tools for this: no web search, none of your connected tools, and it can’t change its notes, your settings or anything elsewhere. If something needs looking up, it offers to and does it when you say yes. What it thinks of by itself never changes how it behaves.',
    'It counts toward the 20 things a bot may start by itself in a day, together with its schedules, tasks and watches. While your Claude plan is at its limit it does nothing.'],
  hands: ['When a job fits another of your bots better, it can hand it over: one bot finds the open task, another files it. Its answer says what went to which bot, and that bot does the job and writes to you in your direct messages. It only happens in your direct messages, never in a channel.',
    'A job never goes back to a bot that already had a part in it. One answer hands over at most 2 jobs, a job is handed on at most 3 times in a row, and at most 5 come from one message. Each uses your Claude plan like any other answer, and counts as one of the 20 runs a day the other bot may start without you writing to it.',
    'What it hands over can come from pages and tools it read, and can influence the other bot. That bot still asks you before it uses a tool you connected.'],
  // /archie alone says the same (apps/gateway/src/commands/alone.js).
  alone: ['It then does most of what you ask it, and what your schedules start, with your tools without asking you first. Before it sends something, or changes what others can see, you get a card with Stop and Send now. If you don’t answer, it goes by itself after about a minute, also while you’re away.',
    'The risk: something it reads, like a message or a web page, can lead it to do what you didn’t want. If you miss the card, it goes out, and a message somebody has read can’t be taken back.',
    'It still waits for your Allow for what can’t be undone (bans, kicks, deletes), for looking things up where others could read the answer, for what somebody else or another bot asks of it, for what a rule, watch or task starts, for tools archie doesn’t know, and for everything while it has Gmail or may know something from your mail. After 50 such things in a day it asks again too.',
    'Two sends that can’t be undone don’t wait for it, and go after the minute like the rest: publishing an announcement to the servers that follow it, and a Slack message that only one person sees.'],
};
const aloneBrief = (is) => (is === 'mail' ? 'It still asks you each time: it has Gmail, or may know something from your mail.' : is ? 'What it sends is shown to you first, and goes by itself after about a minute unless you stop it. Bans, kicks and deletes still wait for you.' : 'It asks you before it uses your tools.');
/** A link that gives somebody else this bot's job and personality to start from. What they see is what is in the fields here. */
function shareBox(to, b) {
  const make = (tag, more) => Object.assign(document.createElement(tag), more);
  const box = panel(to, 'What goes into the link', undefined, 'Somebody else who may use this archie can make their own bot from this. They get what is written here and nothing more: not its memory, your chats, its tools, plans or files.');
  const form = make('form', { className: 'persona share' });
  const field = (label, value, rows, more = {}) => {
    const wrap = make('label', { textContent: label });
    const input = make(rows ? 'textarea' : 'input', { value, ariaLabel: label, oninput: () => { done.hidden = true; }, ...(rows && { rows }), ...more });
    wrap.append(input);
    form.append(wrap);
    return input;
  };
  form.append(make('p', { className: 'job', textContent: 'Take out anything private first. Its job can hold answers and rules you taught it. What you change here is only for the link: your bot stays as it is.' }));
  const done = make('div', { hidden: true });
  const name = field('Name', b.name, 0, { maxLength: 40, pattern: '[a-z0-9][a-z0-9\\-]*', required: true, autocapitalize: 'none', spellcheck: false });
  const personality = field('Personality', tidy(b.personality), 4, { maxLength: 4000 });
  const job = field('Its job', tidy(b.instructions ?? b.job, true), 8, { maxLength: 4000, required: true });
  const row = make('div', { className: 'row' });
  row.append(make('button', { type: 'submit', className: 'small', textContent: 'Copy link' }));
  const link = make('input', { readOnly: true, ariaLabel: 'The link', onfocus: () => link.select() });
  const said = make('p', { className: 'job', role: 'status' });
  done.append(link);
  form.append(row, said, done);
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (!tidy(job.value)) { said.textContent = 'Its job is empty.'; return; }
    link.value = shareLink(location.origin, { name: name.value, personality: personality.value, job: job.value });
    done.hidden = false;
    const copied = await (async () => navigator.clipboard.writeText(link.value))().then(() => true, () => false); // refused, or a browser without it
    said.textContent = [copied ? 'Copied. Send it to whoever you like.' : 'Copy the link below and send it to whoever you like.',
      'The texts are in the link itself, so whoever has it can read them, and it can’t be taken back.',
      link.value.length > 2000 && 'It is too long for a Discord message, which takes 2,000 characters.'].filter(Boolean).join(' ');
    done.scrollIntoView({ block: 'nearest' });
  };
  box.append(form);
}

/** How much the bot does of a permission that is on. The numbers are those of packages/db/src/levels.js; a test compares them. */
const EACH = { less: 2, normal: 5, more: 10 };
/** The most it does with other people, in an hour and in a day. */
const LEVELS = {
  guests: { less: [10, 30], normal: [30, 100], more: [60, 200] },
  joins: { quiet: [6, 30], normal: [12, 60], chatty: [30, 120] },
};
const LEVEL_NOTE = 'Its limit per hour counts Discord and Slack together. The limit per day counts all your bots together, on both.';
const openFolds = new Set(); // the explanations somebody opened, so that they stay open when the page is drawn again
/** One panel of the settings page, with its own heading. on: whether what it is about is switched on, if it can be. brief: what it is about, in a line. */
function panel(to, title, on, brief) {
  const make = (tag, className, textContent = '') => Object.assign(document.createElement(tag), { className, textContent });
  const box = make('div', 'panel');
  const head = make('div', 'panel-head');
  head.append(make('h3', '', title));
  if (on !== undefined) head.append(make('span', on ? 'state on' : 'state', on ? 'On' : 'Off'));
  box.append(head);
  if (brief) box.append(make('p', 'job', brief));
  to.append(box);
  return box;
}
/** One thing the owner can switch: what it does in a line, its button, and everything there is to know about it folded away. pick: draws a choice above the button. */
/** works: what it says next to the title, when that isn't whether it is chosen. */
function switchPanel(to, b, key, { title, on, works = on, brief, label, texts, pick }) {
  const box = panel(to, title, works, brief);
  const add = (into, tag, className, textContent) => into.appendChild(Object.assign(document.createElement(tag), { className, textContent }));
  if (pick) pick(box);
  const flip = add(box, 'button', on ? 'quiet small' : 'small', label);
  const more = fold(box, `${b.name} ${key}`, 'What to know');
  for (const text of texts) add(more, 'p', 'job', text);
  return flip;
}
/** How a bot's own app on one service stands, in a few words. */
function appStatus(a, channels = true) {
  if (!a) return 'No app of its own';
  if (a.status !== 'ok') return 'Stopped working: needs a new token';
  if (a.public) return 'Warning: its app is public';
  const can = channels ? [a.permissions?.guests && 'others can talk to it', a.permissions?.joins && 'joins in'].filter(Boolean) : [];
  return ['Its own app', ...can].join(', ');
}
/** A bot's own app on a service, at the top of that service in its settings: how it stands, and what connects or changes it. */
function connection(to, service, a) {
  const make = (tag, className, textContent = '') => Object.assign(document.createElement(tag), { className, textContent });
  const box = make('div', 'panel');
  const head = make('div', 'panel-head');
  head.append(make('h3', '', 'Its own app'), make('span', a?.status === 'ok' ? 'state on' : 'state', !a ? 'Shared archie' : a.status === 'ok' ? 'Own app' : 'Needs a new token'));
  box.append(head);
  if (!a) box.append(make('p', 'job', `It works through the shared archie here. Give it a ${service} app of its own and it has its own name and picture there, you message it directly, and you choose on its page who it talks to.`));
  to.append(box);
  return box;
}
/** Something folded away under a line that opens it. id: what it is remembered by. */
function fold(box, id, title) {
  const more = Object.assign(document.createElement('details'), { className: 'more', open: openFolds.has(id) });
  more.ontoggle = () => { if (more.open) openFolds.add(id); else openFolds.delete(id); };
  more.append(Object.assign(document.createElement('summary'), { textContent: title }));
  box.append(more);
  return more;
}
/** What is rarely needed about an app, folded away. */
const appSettings = (box, b, service) => fold(box, `${b.name} ${service} app`, 'App settings');
/** A bot's own Discord app: the person makes it in Discord's developer portal and pastes its bot token here. */
function discordApp(card, b) {
  const add = (to, tag, className, textContent) => to.appendChild(Object.assign(document.createElement(tag), { className, textContent }));
  const a = b.discordApp;
  const box = connection(card, 'Discord', a);
  const askToken = () => {
    const form = Object.assign(document.createElement('form'), { className: 'persona' });
    add(form, 'p', 'job', 'In Discord’s developer portal, make an application, open its Bot tab, and copy the bot token (Reset Token). Then add the bot to your server from the OAuth2 page, with permission to view channels, send messages, send messages in threads, read message history and add reactions. Turn off Public Bot there too, so nobody else can add it. Its name and picture here are then set on that app.');
    if (!a) add(form, 'p', 'job', `archie then sets the app’s name to “${b.displayName || b.name}” and gives it the bot’s picture in Discord. You can stop that under App settings.`);
    const input = Object.assign(document.createElement('input'), { type: 'password', autocomplete: 'off', spellcheck: false, placeholder: 'Bot token', required: true });
    const save = Object.assign(document.createElement('button'), { type: 'submit', className: 'small', textContent: 'Save token' });
    const cancel = Object.assign(document.createElement('button'), { type: 'button', className: 'quiet small', textContent: 'Cancel', onclick: () => { stale(); render(); } });
    form.append(input, save, cancel);
    form.onsubmit = async (e) => {
      e.preventDefault();
      save.disabled = true;
      try {
        const done = await call('/api/bots/discord-app', { bot: b.name, token: input.value });
        input.value = '';
        notice(`${b.displayName || b.name} now answers as ${done.appName} on Discord.${done.isPublic ? ' Its app is public: turn off Public Bot in the developer portal.' : ''}`, true);
        stale();
        await refresh();
      } catch (err) { save.disabled = false; problem(err.code); }
    };
    box.replaceChildren(box.children[0], form);
    input.focus();
  };
  if (!a) {
    add(box, 'button', 'small', 'Give it its own Discord app').onclick = askToken;
  } else {
    add(box, 'p', 'job', a.status === 'ok' ? `It is called ${a.name} there.` : `Its own Discord app, ${a.name}, has stopped working: Discord no longer accepts its token. You were told by direct message once. Paste a new token to fix it.`);
    if (a.status !== 'ok') add(box, 'button', 'small', 'New token').onclick = askToken; // what fixes it isn't folded away
    if (a.public) add(box, 'p', 'job', `Warning: this app is public, so anyone could add it to their server. ${a.permissions?.guests || a.permissions?.joins ? 'Your bot could answer others there too, on your Claude plan' : 'archie answers only you'}. Turn off Public Bot in the developer portal.`);
    if (a.note === 'name_rate_limited') add(box, 'p', 'job', 'Discord only lets an app change its name a few times an hour, so the old name stays for now. It is tried again by itself.');
    if (a.note === 'failed') add(box, 'p', 'job', 'The app’s name or picture couldn’t be set just now. It is tried again by itself.');
    const settings = appSettings(box, b, 'Discord');
    // On for a newly connected app; the owner can stop it. It changes the app's name and picture in Discord, for everyone who sees it.
    const sync = add(settings, 'button', 'quiet small', a.sync ? 'Stop setting its name and picture' : `Set the app’s name to “${b.displayName || b.name}”${b.avatar ? ' and its picture' : ''} in Discord`);
    sync.onclick = async () => { afresh(); sync.disabled = true; try { await call('/api/bots/discord-app/sync', { bot: b.name, on: !a.sync }); stale(); await refresh(); savedHere(b.id, 'Saved.'); } catch (err) { sync.disabled = false; problem(err.code); } };
    if (a.status === 'ok') add(settings, 'button', 'quiet small', 'New token').onclick = askToken;
    add(settings, 'button', 'quiet small', 'Back to the shared archie').onclick = async (e) => {
      e.target.disabled = true;
      try { await call('/api/bots/discord-app/remove', { bot: b.name }); stale(); await refresh(); } catch (err) { e.target.disabled = false; problem(err.code); }
    };
  }
}
/** A bot's own Slack app: the person makes it in Slack from a filled-in link and pastes its two tokens here. */
function slackApp(card, b) {
  const add = (to, tag, className, textContent, more) => to.appendChild(Object.assign(document.createElement(tag), { className, textContent, ...more }));
  const a = b.slackApp;
  const box = connection(card, 'Slack', a);
  const redraw = async () => { stale(); await refresh(); };
  const askTokens = async (button) => {
    button.disabled = true;
    let url;
    try { ({ url } = await call('/api/bots/slack-app/link', { bot: b.name })); } catch (err) { button.disabled = false; return problem(err.code); }
    const form = Object.assign(document.createElement('form'), { className: 'persona' });
    if (!a) {
      const first = add(form, 'p', 'job', '1. ');
      add(first, 'a', '', 'Make the app in Slack', { href: url, target: '_blank', rel: 'noopener noreferrer' });
      first.append('. It is filled in already: pick your workspace, press Create, then Install to Workspace.');
      add(form, 'p', 'job', '2. On its OAuth & Permissions page, copy the Bot User OAuth Token. On Basic Information, under App-Level Tokens, make one with the connections:write scope and copy it.');
    } else add(form, 'p', 'job', 'Copy the Bot User OAuth Token from the app’s OAuth & Permissions page, and an app-level token with the connections:write scope from Basic Information.');
    const field = (placeholder) => add(form, 'input', '', '', { type: 'password', autocomplete: 'off', spellcheck: false, required: true, placeholder });
    const bot = field('Bot token (xoxb-…)');
    const app = field('App-level token (xapp-…)');
    const save = add(form, 'button', 'small', 'Save tokens', { type: 'submit' });
    add(form, 'button', 'quiet small', 'Cancel', { type: 'button', onclick: () => { stale(); render(); } });
    form.onsubmit = async (e) => {
      e.preventDefault();
      save.disabled = true;
      try {
        const done = await call('/api/bots/slack-app', { bot: b.name, botToken: bot.value, appToken: app.value });
        bot.value = app.value = '';
        notice(`${b.displayName || b.name} now answers as ${done.appName} on Slack.`, true);
        await redraw();
      } catch (err) { save.disabled = false; problem(err.code); }
    };
    box.replaceChildren(box.children[0], form);
    bot.focus();
  };
  if (!a) {
    add(box, 'button', 'small', 'Give it its own Slack app').onclick = (e) => askTokens(e.target);
  } else {
    add(box, 'p', 'job', a.status === 'ok' ? `It is called ${a.name} there.` : `Its own Slack app, ${a.name}, has stopped working: Slack no longer accepts its tokens. Paste new tokens to fix it.`);
    if (a.status !== 'ok') add(box, 'button', 'small', 'New tokens').onclick = (e) => askTokens(e.target);
    const settings = appSettings(box, b, 'Slack');
    if (a.status === 'ok') add(settings, 'button', 'quiet small', 'New tokens').onclick = (e) => askTokens(e.target);
    add(settings, 'button', 'quiet small', 'Back to the shared archie').onclick = async (e) => {
      e.target.disabled = true;
      try { await call('/api/bots/slack-app/remove', { bot: b.name }); await redraw(); } catch (err) { e.target.disabled = false; problem(err.code); }
    };
  }
}
/** What others can use through a bot, each with its own switch: shown once others can talk to it. The names are those of packages/db/src/guest-tools.js. */
const GUEST_TOOLS = [{
  name: 'web_search',
  title: 'Web search',
  start: 'Let it search the web for others',
  stop: 'Stop searching the web for others',
  brief: ['It can’t look anything up for others.', 'It can search the web when others ask it something.'],
  off: 'It can’t look anything up for others. You can let it search the web when their question needs it. That would use more of your Claude plan for each answer, and with an API key Anthropic also charges for each search.',
  on: 'It can search the web when others ask it something. That uses more of your Claude plan for each answer, and with an API key Anthropic also charges for each search.',
  note: 'It is told to keep its instructions out of its searches, but people may still talk it into it, so keep private things out of those.',
}, {
  name: 'linear',
  title: 'Linear',
  connected: true, // a tool of the owner's own: only offered while it is connected to this bot
  start: 'Let it use Linear for others',
  stop: 'Stop using Linear for others',
  brief: ['It can’t use your Linear for others. If you let it, it asks you each time.', 'When others need Linear, you get the exact request to allow or decline.'],
  off: 'It can’t use your Linear for others. You can let it ask you: when somebody’s question needs Linear, archie sends you the exact request, and nothing happens unless you press Allow.',
  on: 'When somebody’s question needs Linear, archie sends you the exact request with Allow and Decline buttons. You have 4 minutes to answer. Without a yes, it answers without Linear.',
  note: 'What Linear sends back can end up in its answer, where everybody in that channel can read it. Allow only what they may see. With this on, it doesn’t search the web for others, so nothing from Linear ends up in a search. While it waits for you, your bots don’t answer anybody else’s messages.',
}];
const REMINDERS_BRIEF = ['It can’t remind others of anything.', 'Others can have it remind them of something once, in the channel where they ask.'];
const othersCanTalk = (b) => !!(b.discordApp?.permissions?.guests || (b.slackApp?.permissions?.channels && b.slackApp.permissions.guests));
const joinsIn = (b) => !!(b.discordApp?.permissions?.joins || (b.slackApp?.permissions?.channels && b.slackApp.permissions.joins));
function guestToolsBox(card, b) {
  for (const t of GUEST_TOOLS) {
    const on = !!b.guestTools?.includes(t.name);
    if (t.connected && !on && !b.guestToolsConnected?.includes(t.name)) continue;
    const off = t.name === 'web_search' && b.noWeb; // for everybody: this one then waits
    const flip = switchPanel(card, b, `tool ${t.name}`, { title: t.title, on, works: on && !off, brief: off ? `Searching the web is off for this bot. ${on ? 'You allowed it for others, for when it is on again.' : ''}`.trim() : t.brief[+on], label: on ? t.stop : t.start, texts: [on ? t.on : t.off, t.note] });
    const allow = (to) => call('/api/bots/guest-tool', { id: b.id, tool: t.name, on: to });
    /** Only a yes can be taken back at once: letting others use it again is read first. */
    const back = () => savedBy(async () => { await allow(false); stale(); }, 'Put back.');
    flip.onclick = async () => { afresh(); flip.disabled = true; try { await allow(!on); stale(); await refresh(); savedHere(b.id, 'Saved.', !on && back); } catch (err) { flip.disabled = false; problem(err.code); } };
  }
}
/** May others have it remind them of something? And, while they may, what is waiting, for its owner to see and cancel. They wrote those words, so they are only ever set as text. */
function remindersBox(card, b) {
  const on = !!b.guestReminders;
  const put = (to, tag, className, textContent, more = {}) => to.appendChild(Object.assign(document.createElement(tag), { className, textContent, ...more }));
  let sure; // where it asks to be sure, right above the button
  const flip = switchPanel(card, b, 'guest reminders', { title: 'Reminders', on, brief: REMINDERS_BRIEF[+on], pick: (box) => { sure = put(box, 'p', 'job', '', { hidden: true, tabIndex: -1 }); },
    label: on ? 'Stop reminding others' : 'Let others ask for reminders',
    texts: ['Somebody can write “remind me tomorrow at 3 to send the report”. The bot says what it set, and then mentions them in that channel when it’s time, with those words. They see and cancel only their own, by asking the bot in the same channel. Everybody there can read it.',
      'Each reminder goes out once. Up to 5 can wait for each person and 20 for the bot, at most a year ahead. It never makes the bot do anything else later.',
      'Asking uses your Claude plan. Sending the reminder doesn’t.',
      'Turning this off deletes the reminders that are waiting. So does no longer letting others talk to it, or giving its app a new token.'] });
  /** pressed: the button, first, and those that wait with it. */
  const turn = async (...pressed) => {
    const from = document.activeElement;
    afresh();
    wait(pressed, true);
    try {
      await call('/api/bots/guest-reminders', { id: b.id, on: !on });
      stale();
      await refresh();
      savedHere(b.id, 'Saved.');
    } catch (err) {
      wait(pressed, false);
      if (pressed.includes(from) && document.activeElement === document.body) from.focus({ preventScroll: true }); // it lost the focus while it waited
      problem(err.code);
    }
  };
  flip.onclick = () => {
    if (!on) return turn(flip);
    const asking = (yes) => { sure.hidden = !yes; flip.hidden = yes; };
    sure.replaceChildren();
    put(sure, 'span', '', 'This deletes every reminder that is waiting, for good. The people who asked aren’t told. ');
    const yes = put(sure, 'button', 'small', 'Yes, stop and delete them', { onclick: () => turn(yes, no) });
    const no = put(sure, 'button', 'quiet small', 'Keep it on', { onclick: () => { asking(false); flip.focus({ preventScroll: true }); } });
    asking(true);
    sure.focus({ preventScroll: true }); // the question, not its button: a key held down would answer it
  };
  if (!on) return;
  const at = (time) => new Date(time).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  const { add, box, ask, shut, cancelButton } = askingBox(panel(card, 'Waiting reminders', undefined, 'What others asked it to remind them of.'), 'See what’s waiting', () => ask('/api/bots/guest-reminders/list', { id: b.id }, (r) => r.reminders), draw);
  function draw(list) {
    box.replaceChildren();
    const title = add(box, 'h3', '', 'What it will remind others of', { tabIndex: -1 });
    if (!list.length) add(box, 'p', 'job', 'Nothing is waiting.');
    const rows = add(box, 'ul', '', '');
    for (const r of list) {
      const li = add(rows, 'li', '', '');
      add(li, 'p', 'from', at(r.due));
      const who = add(li, 'p', 'job', `For ${SERVICE[r.surface]} user ${r.guest}. `);
      // archie keeps no names. On Discord it doesn't keep the server either, which a link to the channel would need.
      const [text, ...to] = r.surface === 'slack' ? ['Open the channel', 'app.slack.com/client', r.workspaceId, r.channelId] : ['Open their profile', 'discord.com/users', r.guest];
      add(who, 'a', '', text, { href: `https://${to[0]}/${to.slice(1).map(encodeURIComponent).join('/')}`, target: '_blank', rel: 'noopener noreferrer' });
      add(li, 'p', 'fact', r.words);
      cancelButton(li, `${at(r.due)}, ${r.words}`, () => ask('/api/bots/guest-reminders/cancel', { id: b.id, reminder: r.id }, (left) => left.reminders, li), () => draw(list));
    }
    if (list.length) add(box, 'p', 'job', 'They aren’t told when you cancel one. One that is just being sent can’t be stopped.');
    add(box, 'button', 'quiet small', 'Close', { onclick: () => shut().focus({ preventScroll: true }) });
    return title;
  }
}
/** What its owner told it not to ask about again, on a card. Only a card makes one; here each can be stopped. */
function withoutAskingBox(card, b) {
  const day = (time) => new Date(time).toLocaleDateString([], { dateStyle: 'medium' });
  const { add, box, ask, shut, cancelButton } = askingBox(panel(card, 'What it doesn’t ask about', undefined, `Calls you pressed “Don’t ask again” for. ${b.worksAlone ? 'It also works on its own, which you can turn off under By itself.' : 'Everything else still gets a card.'}`), 'See what it may do', () => ask('/api/bots/without-asking/list', { id: b.id }, (r) => r), draw);
  function draw({ rules, most }) {
    box.replaceChildren();
    const title = add(box, 'h3', '', 'What it may do without asking', { tabIndex: -1 });
    if (!rules.length) add(box, 'p', 'job', b.worksAlone ? 'Nothing that you pressed “Don’t ask again” for.' : 'Nothing. It asks you about every call.');
    const list = add(box, 'ul', '', '');
    for (const r of rules) {
      const li = add(list, 'li', '', '');
      add(li, 'p', 'fact', r.says);
      if (r.same.length) add(li, 'p', 'job', `Always the same: ${r.same.map((v) => `${v.name} ${v.value}`).join(', ')}`);
      add(li, 'p', 'job', `${r.used ? `Used ${r.used === 1 ? 'once' : `${r.used} times`}, ${r.today} of ${most} today. Last on ${day(r.last)}.` : 'Not used yet.'} Ends on ${day(r.ends)}.`);
      cancelButton(li, r.says, () => ask('/api/bots/without-asking/stop', { id: b.id, rule: r.id }, (left) => left, li), () => draw({ rules, most }), { label: 'Stop this', sure: 'It will ask you again. ', yes: 'Yes, stop it' });
    }
    add(box, 'button', 'quiet small', 'Close', { onclick: () => shut().focus({ preventScroll: true }) });
    return title;
  }
}
const handsBrief = (on) => (on ? 'It can give a job to another of your bots, which then answers you itself.' : 'It can’t give work to your other bots.');
/** The browser's own name for where its owner is. */
const zoneHere = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const clock = (hour) => `${String(hour).padStart(2, '0')}:00`;
/** What it may do unasked for its owner, with what that can cost, which is said before it is switched on. */
const checkInsBrief = ({ on, perDay, from, to }) => (on ? `It may message you first when it has something for you, at most ${['', 'once', 'twice', 'three times'][perDay]} a day and never between ${clock(from)} and ${clock(to)}.` : 'It only messages you first when you set a schedule, task or watch.');
/** The bot's choices for what it does with others and by itself: what is chosen, what saving another takes, and what to ask first. The page draws them, and Undo goes by them. */
function choicesOf(b) {
  const rows = [];
  for (const service of ['slack', 'discord']) {
    const a = b[`${service}App`];
    if (!a) continue;
    const slack = service === 'slack';
    const know = KNOW[service];
    const may = a.permissions ?? {};
    const levels = { guests: 'normal', joins: 'normal', ...a.levels };
    const permit = (permission, on) => [`/api/bots/${service}-app/permission`, { id: a.id, version: a.version, permission, on }];
    /** The limit goes before the switch, so that it never does more than was chosen. */
    const limit = (permission, level) => (level === levels[permission] ? [] : [[`/api/bots/${service}-app/level`, { id: a.id, version: a.version, permission, level }]]);
    const numbers = (permission) => Object.entries(LEVELS[permission]).map(([level, most]) => [level, ...most]);
    const open = !slack || !!may.channels;
    const now = !open ? 'dm' : may.guests ? levels.guests : 'channels';
    const reach = (value) => ['dm', 'channels'].indexOf(value) + 1 || 3;
    /** The same thing, more often: that is asked too, with what it comes to. */
    const raise = (permission, from, to, title, text) => (LEVELS[permission][to]?.[1] > LEVELS[permission][from]?.[1] ? { title, yes: 'Yes, more often', texts: [text(LEVELS[permission][to][1], LEVELS[permission][from][1]), LEVEL_NOTE] } : null);
    rows.push({
      key: `talk-${service}`, title: `On ${SERVICE[service]}, it answers`, now,
      choices: [...slack ? [['dm', 'Only you', may.joins && open ? 'In direct messages. It stops joining in too' : 'In direct messages'], ['channels', 'Only you, in channels too', 'When you mention it there']] : [['channels', 'Only you', 'In direct messages, and when you mention it']],
        ...numbers('guests').map(([level, hour, day]) => [level, `Others too, up to ${day} replies a day`, `When they mention it. Up to ${hour} an hour`])],
      know: [...know.channels(open), ...open ? know.guests(now !== 'channels') : [], ...open && now !== 'channels' ? [`One person gets up to ${EACH[levels.guests]} replies in 10 minutes.`, LEVEL_NOTE] : []],
      // Others only get in where channels are on, and archie switches them off with channels, joining in too.
      save: (to) => [...reach(to) === 3 ? limit('guests', to) : [], ...slack && (reach(to) > 1) !== open ? [permit('channels', !open)] : [],
        ...reach(to) > 1 && (reach(to) === 3) !== (now !== 'channels' && open) ? [permit('guests', reach(to) === 3)] : []],
      ask: (to) => (reach(to) > reach(now) ? { title: reach(to) === 3 ? `Let others on ${SERVICE[service]} talk to it?` : 'Let it answer you in channels?', yes: reach(to) === 3 ? 'Let them' : 'Let it', texts: [...open ? [] : know.channels(false), ...reach(to) === 3 ? know.guests(false) : []] }
        : reach(now) === 3 && reach(to) < 3 && b.guestReminders ? { title: 'Delete the reminders too?', yes: 'Yes, and delete them', texts: [`Others can no longer talk to it on ${SERVICE[service]} then. That also deletes every reminder they asked it for there that is still waiting, for good. They aren’t told.`] }
        : raise('guests', now, to, `Let others on ${SERVICE[service]} get more replies?`, (most, was) => `It could then answer others up to ${most} times a day instead of ${was}, and one person up to ${EACH[to]} times in 10 minutes. Each reply uses your Claude plan.`)),
    });
    if (!open) continue;
    rows.push({
      key: `joins-${service}`, title: `On ${SERVICE[service]}, it joins in unasked`, now: may.joins ? levels.joins : 'never',
      choices: [['never', 'Never', 'It waits to be mentioned'], ...numbers('joins').map(([level, hour, day]) => [level, { quiet: 'Now and then', normal: 'When it can help', chatty: 'Often' }[level], `${{ quiet: 'Only when it is sure', normal: 'It answers open questions', chatty: 'Joins the chat too' }[level]}. Reads along up to ${hour} times an hour, ${day} a day`])],
      know: [...know.joins(!!may.joins), ...may.joins ? [LEVEL_NOTE] : []],
      save: (to) => [...to === 'never' ? [] : limit('joins', to), ...(to !== 'never') === !!may.joins ? [] : [permit('joins', to !== 'never')]],
      ask: (to) => (!may.joins && to !== 'never' ? { title: `Let it join in on ${SERVICE[service]}?`, yes: 'Let it join in', texts: know.joins(false) }
        : may.joins && raise('joins', levels.joins, to, `Let it join in more often on ${SERVICE[service]}?`, (most, was) => `It could then read along up to ${most} times a day instead of ${was}, and uses your Claude plan each time. ${JOINING}`)) || null,
    });
  }
  const flag = (path) => (to) => [[path, { id: b.id, on: to === 'yes' }]];
  if (state.webChoice || b.noWeb) rows.push({
    key: 'web', group: 'tools', title: 'Searches the web', now: b.noWeb ? 'no' : 'yes', note: b.noWeb ? 'Its look-ups and other tools still work' : '',
    choices: [['yes', 'Yes', 'Without asking you each time'], ['no', 'No', 'From its next answer on, not for others either']], save: flag('/api/bots/web-search'),
    ask: (to) => (b.noWeb && to === 'yes' ? { title: 'Let it search the web?', yes: 'Let it', texts: ['It could then search whenever it thinks that helps, without asking you each time. What it searches for leaves archie.', ...othersCanTalk(b) && b.guestTools?.includes('web_search') ? ['It would search for others who talk to it too: you allowed that under What others can use.'] : []] } : null),
  });
  rows.push({
    key: 'channels', title: 'Reads other channels', now: b.readChannels ? 'yes' : 'no', choices: [['no', 'No', 'It can’t look into them'], ['yes', 'When asked', 'Only channels it is in']], know: KNOW.reads, save: flag('/api/bots/read-channels'),
    ask: (to) => (to === 'yes' ? { title: 'Let it read other channels?', yes: 'Let it read them', texts: KNOW.reads } : null),
  });
  const own = { on: false, perDay: 1, from: 21, to: 9, ...b.checkIns };
  const checkIns = (change) => [['/api/bots/check-ins', { id: b.id, on: own.on, perDay: own.perDay, from: own.from, to: own.to, ...change, zone: zoneHere() }]];
  rows.push({
    key: 'first', group: 'itself', title: 'Messages you first', now: own.on ? String(own.perDay) : '0', know: KNOW.first,
    choices: [['0', 'Never', 'Only for schedules, tasks and watches you set'], ['1', 'At most once a day'], ['2', 'At most twice a day'], ['3', 'At most three times a day']],
    save: (to) => checkIns(to === '0' ? { on: false } : { on: true, perDay: Number(to) }),
    ask: (to) => (!own.on && to !== '0' ? { title: 'Let it message you first?', yes: 'Let it', texts: KNOW.first }
      : own.on && Number(to) > own.perDay ? { title: 'Let it message you more often?', yes: 'Yes, more often', texts: [`It could then message you up to ${to} times a day instead of ${own.perDay}. Each time a day you allow costs one full answer from your Claude plan, also when it finds nothing worth sending.`] } : null),
  });
  const hours = (not) => Array.from({ length: 24 }, (_, h) => [String(h), clock(h)]).filter(([h]) => h !== String(not));
  if (own.on) for (const [key, title, end, other] of [['from', 'Quiet from', 'from', 'to'], ['until', 'Quiet until', 'to', 'from']]) {
    rows.push({ key, group: 'itself', title, note: `In ${own.zone ?? zoneHere()} time`, now: String(own[end]), choices: hours(own[other]), save: (to) => checkIns({ [end]: Number(to) }), ask: () => null /* when, not how often */ });
  }
  rows.push({
    key: 'hands', group: 'itself', title: 'Passes work to your other bots', now: b.handsOff ? 'yes' : 'no', know: KNOW.hands, choices: [['no', 'No', 'It keeps its work to itself'], ['yes', 'When another one fits better', 'Each job uses your Claude plan']],
    save: flag('/api/bots/hand-offs'), ask: (to) => (to === 'yes' ? { title: 'Let it pass work on?', yes: 'Let it', texts: KNOW.hands } : null),
  });
  rows.push({
    key: 'alone', group: 'itself', title: 'Works on its own', now: b.worksAlone ? 'yes' : 'no', note: b.worksAlone === 'mail' ? aloneBrief('mail') : '', know: KNOW.alone,
    choices: [['no', 'No', 'It asks you before it uses your tools'], ['yes', 'Yes', 'You get about a minute to stop what it sends']],
    save: flag('/api/bots/works-alone'), ask: (to) => (to === 'yes' ? { title: 'Let it work on its own?', yes: 'Let it', texts: KNOW.alone } : null),
  });
  return rows;
}
let asking = null; // the question that is open: called with the answer, it closes it
/** Asks before something is opened up or deleted. Anything but the button that says so is a no, and so is leaving the page. typed: it repeats what was typed in a chat, so it goes when that has to leave the page. */
function sure({ title, texts, yes, typed = false }) {
  asking?.(false);
  return new Promise((answer) => {
    const box = $('ask');
    const end = (to) => {
      if (asking !== end) return;
      asking = null;
      if (box.open) box.close();
      if (box.contains(document.activeElement)) document.activeElement.blur(); // what asked is gone from the page: whoever waits for the answer sees that the keyboard has no place
      if (typed) $('ask-text').replaceChildren();
      answer(to);
    };
    asking = Object.assign(end, { typed });
    $('ask-title').textContent = title;
    $('ask-text').replaceChildren(...texts.map((textContent) => Object.assign(document.createElement('p'), { textContent })));
    $('ask-yes').textContent = yes;
    $('ask-yes').onclick = () => end(true);
    $('ask-no').onclick = () => end(false);
    box.oncancel = () => end(false);
    box.onclose = () => { if (!box.open) end(false); }; // it comes a moment late: when open again, it is about the question before
    box.showModal();
    $('ask-text').scrollTop = 0;
    $('ask-title').focus({ preventScroll: true }); // the question, not its button: a key held down would answer it
  });
}
let savedTimer = 0;
/** "Saved" at the bottom of the page, with Undo where there is one. Without words it goes away. */
function saved(text, undo) {
  clearTimeout(savedTimer);
  $('saved').replaceChildren();
  if (!text) return;
  const box = Object.assign(document.createElement('p'), { textContent: text });
  if (undo) box.append(Object.assign(document.createElement('button'), { type: 'button', textContent: 'Undo', onclick: undo }));
  $('saved').append(box);
  const go = () => { if ($('saved').contains(document.activeElement)) savedTimer = setTimeout(go, 12_000); else saved(); };
  savedTimer = setTimeout(go, 12_000);
}
/** Does what the person asked and says so at the bottom of the page. What goes wrong is said by itself. text may be a function, for what is only known afterwards. */
async function savedBy(fn, text, undo, doing = '') { // fn gives false when there was nothing to change, and so nothing to undo
  const still = samePersonStill();
  const from = shown;
  let done = false;
  saved();
  await act(async () => { if (await fn() === false) undo = null; done = true; }, doing);
  if (done && still() && shown === from && $('notice').hidden) saved(typeof text === 'function' ? text() : text, undo);
}
/** Takes away what was said about the change before this one. */
const afresh = () => { saved(); notice(); };
/** The same for a button on a bot's page that did it already: only while that page is still in sight. */
const savedHere = (id, text, undo) => { if (onPageOf(id) && $('notice').hidden) saved(text, undo); };
/** Saves one of those choices. What opens the bot up asks first, and Undo is only offered where going back needs no question. back: this is that Undo, with what it rested on when it was offered. */
async function changeTo(id, key, to, back = '') {
  const find = () => { const b = state?.bots.find((one) => one.id === id); return b && choicesOf(b).find((row) => row.key === key); };
  const rests = (one, value) => JSON.stringify([one.now, one.ask(value), one.save(value)]);
  const again = () => { stale(); render(); focusOn(key); }; // the page as it is saved
  const moved = () => { again(); saved('Nothing was saved: its settings changed in the meantime. This is how they are now.'); };
  saved();
  let row = find();
  if (!row) return again();
  if (back && rests(row, to) !== back) return moved();
  /** A yes counts for what the question said: when something it rests on changed in the meantime, it is asked again as it is now. */
  for (let question = row.ask(to), told = ''; question; question = row.ask(to)) {
    const before = rests(row, to);
    if (!await sure({ ...question, texts: [...told ? [told] : [], ...question.texts] })) { stale(); if (state && shown === 'settings') again(); return; }
    row = find();
    if (!row) return again();
    if (rests(row, to) === before) break;
    if (!row.ask(to)) return moved(); // that yes was for something else
    told = 'Its settings changed while this was open. This is what it means now.';
  }
  const calls = row.save(to);
  const from = row.now; // what this change replaces, so what Undo goes back to
  let done = false;
  await act(async () => {
    try {
      for (const [path, body] of calls) await call(path, body, AbortSignal.timeout(ANSWER_MS));
      done = true;
    } finally { stale(); }
  });
  if (!state || shown !== 'settings' || state.bots.find((b) => b.id === id)?.name !== setting) return;
  focusOn(key);
  const now = find();
  if (done && now?.now === to) saved(back ? 'Put back.' : 'Saved.', !back && !now.ask(from) && (() => changeTo(id, key, from, rests(now, from))));
}
const SERVICE = { discord: 'Discord', slack: 'Slack' };
/** Can a bot that has this tool use it now? */
const toolWorks = (t) => t.state === 'ready' && !t.off && !!tools?.open;
let tellTools = () => {}; // brings the tools in that list up to date: they are looked up apart from the bot
/**
 * Everything a bot may do, for its owner and for others, in one list. It only tells: each choice stays in its own place, and goTo leads there. On is what works.
 * What waits for a switch that is off counts as off. What is allowed but can't work at the moment is "Not now", with the reason: it is back on once that is over.
 */
function mayBox(card, b, goTo) {
  const make = (tag, className, textContent = '') => Object.assign(document.createElement(tag), { className, textContent });
  const tell = (el, on, stuck) => Object.assign(el, { className: on && !stuck ? 'state on' : 'state', textContent: !on ? 'Off' : stuck ? 'Not now' : 'On' });
  const listOf = (title, brief) => {
    const ul = make('ul', 'may');
    panel(card, title, undefined, brief).append(ul);
    /** stuck: why it can't work now, though it is allowed. to: opens where it is changed, or put right. */
    return (what, on, text, to, stuck = '') => {
      const li = make('li', '');
      const head = make('div', 'panel-head');
      const about = make('p', 'job');
      const change = Object.assign(make('button', 'change', 'Change'), { ariaLabel: `Change: ${what}` });
      head.append(make('strong', '', what), make('span', ''));
      const say = (on, text, to, stuck = '') => { tell(head.lastChild, on, stuck); about.textContent = on && stuck ? stuck : text; change.onclick = to; };
      say(on, text, to, stuck);
      li.append(head, about, change);
      ul.append(li);
      return { state: head.lastChild, about, say };
    };
  };
  const { discordApp, slackApp } = b;
  const channels = !!slackApp?.permissions?.channels;
  const apps = [['discord', discordApp, true], ['slack', slackApp, channels]].filter(([, a]) => a);
  const down = (a) => (a.status === 'ok' ? '' : 'Its own app has stopped working. Give it a new token.');
  const at = (service, a, key) => () => goTo(down(a) ? service : `${key}-${service}`); // its choice on the page, or the app that has to work first
  const appRow = (add, service, a, what, on, text, key = 'talk') => add(what, on, text, at(service, a, key), down(a));
  const ownApps = () => goTo(state.chats.some((c) => c.surface === 'discord') ? 'discord' : 'slack'); // where it could get one
  const talk = othersCanTalk(b);
  const talksNow = apps.some(([, a, open]) => open && !down(a) && a.permissions?.guests);

  const webRow = state.webChoice || b.noWeb;
  const you = listOf('For you', 'Without a switch, it answers you in direct messages and when you mention the shared archie in a channel, opens pictures and files you send it, ' + (webRow ? '' : 'searches the web, ') + 'and works with its own notes and files. It asks you before it saves a schedule or a setting you ask it for.');
  if (webRow) you('Search the web', !b.noWeb, b.noWeb ? 'It can’t search the web, for you or for others.' : 'When it thinks that helps, without asking you each time.', () => goTo('web'));
  const mention = 'When you mention its own app there. Everyone in that channel can read the answer.';
  if (discordApp) you('Answer you in Discord servers', true, mention, at('discord', discordApp, 'talk'), down(discordApp));
  if (slackApp) appRow(you, 'slack', slackApp, 'Answer you in Slack channels', channels, channels ? mention : 'Its own app doesn’t answer in channels.');
  you('Read other channels', b.readChannels, !b.readChannels ? 'It can’t look into other channels.' : `When asked, and only channels that whoever asks can see themselves${talk ? '. This counts for others too' : ''}.`, () => goTo('channels'));
  you('Message you first', b.checkIns?.on, checkInsBrief({ ...b.checkIns, on: b.checkIns?.on }), () => goTo('first'));
  you('Hand work to your other bots', b.handsOff, handsBrief(b.handsOff), () => goTo('hands'));
  you('Work on its own', !!b.worksAlone, aloneBrief(b.worksAlone), () => goTo('alone'), b.worksAlone === 'mail' ? aloneBrief('mail') : '');
  const row = you('Use tools you connected', false, '', toPage('tools'));
  tellTools = () => {
    const its = tools?.list?.filter((t) => t.bots.includes(b.name)) ?? [];
    const named = (fits) => its.filter(fits).map((t) => t.name);
    const works = named((t) => toolWorks(t) && canAct(b, t));
    const broken = named((t) => toolWorks(t) && !canAct(b, t));
    const off = named((t) => tools.open && (t.state === 'off' || (t.state === 'ready' && t.off)));
    const again = named((t) => tools.open && !['ready', 'removing', 'off'].includes(t.state));
    const shut = tools?.open ? [] : named((t) => t.state !== 'removing'); // they may not use tools any more, and what they had stays saved
    const going = named((t) => t.state === 'removing');
    tell(row.state, its.length, !works.length).hidden = !tools?.list;
    row.about.textContent = !tools ? 'Looking them up…' : tools.failed ? 'Couldn’t look them up.' : !its.length ? 'None yet.' : [
      works.length && `${all(works)}, in channels too.`,
      broken.length && `${all(broken)} can’t be used until its own app there works again.`,
      off.length && `${all(off)} can’t be used here for now. You don’t need to connect ${off.length > 1 ? 'them' : 'it'} again.`,
      again.length && `${all(again)} can’t be used until you connect ${again.length > 1 ? 'them' : 'it'} again.`,
      shut.length && `${all(shut)} can’t be used: connecting your own tools isn’t open to you now.`,
      going.length && `${all(going)} ${going.length > 1 ? 'are' : 'is'} being removed. A bot that’s already running may still use ${going.length > 1 ? 'them' : 'it'} until it’s done.`].filter(Boolean).join(' ');
  };

  const others = listOf('For other people', 'It can’t open your files, its notes or what archie remembers about you for them. It does know its own personality, greeting and instructions, and people may get those out of it, so keep private things out of them. What you allow it to look up for them can end up in its answer.');
  if (!apps.length) others('Talk to it', false, 'It has no app of its own. Through the shared archie, people only reach their own bots.', ownApps);
  for (const [service, a, open] of apps) {
    for (const [permission, what, text, not] of [['guests', `Talk to it on ${SERVICE[service]}`, 'By mentioning it. They only get a reply.', 'It doesn’t answer other people who mention it there.'], ['joins', `Hear from it unasked on ${SERVICE[service]}`, 'It reads along in channels it is in and joins in on its own.', 'It doesn’t speak up on its own there.']]) {
      const on = open && !!a.permissions?.[permission];
      const level = a.levels?.[permission] ?? 'normal';
      const each = permission === 'guests' ? ` One person gets up to ${EACH[level]} in 10 minutes.` : '';
      appRow(others, service, a, what, on, on ? `${text} Up to ${LEVELS[permission][level].join(' times an hour, ')} a day.${each}` : not, permission === 'joins' && open ? 'joins' : 'talk');
    }
  }
  others('Get reminders from it', talk && b.guestReminders, talk ? REMINDERS_BRIEF[+!!b.guestReminders] : 'Let others talk to it first.',
    talk ? () => goTo('tools') : apps.length ? at(apps[0][0], apps[0][1], 'talk') : ownApps, talksNow ? '' : 'Nobody else can talk to it until its own app works again.');
  const rows = GUEST_TOOLS.filter((t) => !t.connected || b.guestTools?.includes(t.name) || b.guestToolsConnected?.includes(t.name)).map((t) => [t, others(`Get answers with ${t.title.replace('Web', 'web')}`, false, '')]);
  const tellOwn = tellTools;
  tellTools = () => {
    tellOwn();
    const shut = tools?.open === false; // then no tool of theirs reaches a bot, connected or not
    const there = (t) => !t.connected || (!shut && !!b.guestToolsConnected?.includes(t.name));
    const allowed = (t) => !!b.guestTools?.includes(t.name);
    const instead = GUEST_TOOLS.some((t) => t.connected && allowed(t) && there(t)); // Linear, which goes before the web
    const unknown = !tools?.list && instead && talksNow; // whether they may still use their own tools comes with the list, and the web waits for that too
    for (const [t, row] of rows) {
      const stuck = !there(t) ? (shut ? `It can’t reach your ${t.title}: connecting your own tools isn’t open to you now.` : `It can’t reach your ${t.title}. Connect it again under Tools.`)
        : !talksNow ? 'Nobody else can talk to it until its own app works again.' : !t.connected && b.noWeb ? 'It doesn’t search the web at all now.' : !t.connected && instead ? 'With Linear on for others, it doesn’t search the web for them.' : '';
      row.say(talk && allowed(t), talk ? t.brief[+allowed(t)] : 'Let others talk to it first.',
        talk ? (there(t) ? () => goTo('tools') : toPage('tools')) : apps.length ? at(apps[0][0], apps[0][1], 'talk') : ownApps, stuck);
      row.state.hidden = unknown && allowed(t);
      if (row.state.hidden) row.about.textContent = tools?.failed ? 'You allowed this, but archie couldn’t look up whether it works right now.' : 'Looking it up…';
    }
  };
  tellTools();
}
/** What came of a look at a conversation (joins) or of a message from somebody else (guests), by the words of packages/db/src/quiet.js. */
const CAME_OF_IT = {
  joins: {
    spoke: 'Joined in.', silent: 'Looked and chose to say nothing.', unread: 'Found nothing to answer. The talk had moved on, or it isn’t allowed to read there.',
    dropped: 'Skipped a look: it took too long to get to it, or something was switched off or signed out meanwhile.', failed: 'Tried to look, but something went wrong.',
  },
  guests: { spoke: 'Answered somebody.', dropped: 'Skipped somebody’s message: it took too long to get to it, or something was switched off meanwhile.', failed: 'Tried to answer somebody, but something went wrong.' },
  either: {
    usage_limit: 'Said nothing: your Claude plan was at its limit.', signed_out: 'Said nothing: your Claude sign-in didn’t work.', busy: 'Said nothing: Claude was too busy.',
    held_back: 'Said nothing: its answer repeated its own instructions, so it was held back.',
  },
};
/** Why a bot is quiet now, as sentences. at: writes a time. */
function quietNow({ claude, apps, reached, lookedAt }, at, paused) {
  const now = [];
  if (paused) now.push('All your bots are paused. Press “Turn bots back on” in the menu.');
  if (!claude.signedIn) now.push(claude.expiredAt ? `Your Claude sign-in expired on ${at(claude.expiredAt)}. It can’t answer until you sign in again.` : 'You aren’t signed in to Claude, so it can’t answer.');
  if (claude.limitedUntil) now.push(`Your Claude plan is at its usage limit until about ${at(claude.limitedUntil)}.`);
  for (const a of apps) if (!a.works) now.push(`Its own ${SERVICE[a.service]} app has stopped working, so it hears nothing there.`);
  for (const r of reached) {
    const where = SERVICE[r.service];
    now.push({
      hour: r.lane === 'joins' ? `On ${where} it has read along as often as it may this hour. It can again after ${at(r.until)}.` : `On ${where} it has used up its replies to others for this hour. It can answer them again after ${at(r.until)}.`,
      day: r.lane === 'joins' ? `On ${where} your bots have read along as often as they may in a day. The next time is possible after ${at(r.until)}.` : `On ${where} your bots have used up their replies to others for the day. The next one is possible after ${at(r.until)}.`,
      spoke: `It had something to say on ${where} a little while ago, so it leaves that channel alone until ${at(r.until)}.`,
      person: `Somebody on ${where} has used up their replies for now. They can get one again after ${at(r.until)}.`,
    }[r.span]);
  }
  if (!apps.some((a) => a.works && a.joins)) now.push('Joining in on its own is off, so it doesn’t speak up in conversations by itself.');
  else if (!lookedAt) now.push('It has no finished look at a conversation from the last day. Often that means nobody wrote where it can read along, or the chat service doesn’t let it read there.');
  return now.length ? now : ['No sign-in problem or used-up limit is holding it back right now.'];
}
/** How much a bot was used lately, and by whom. Numbers only: what others wrote isn't in the answer. */
function useBox(card, b) {
  const { add, box, ask, shut } = askingBox(card, 'See how much it’s used', () => ask('/api/bots/use', { id: b.id }, (use) => use), (use) => {
    box.replaceChildren();
    const title = add(box, 'h3', '', 'Answers in the last 7 and 30 days', { tabIndex: -1 });
    const list = add(box, 'ul', '', '');
    const row = (who, { week, month }) => {
      const li = add(list, 'li', '', '');
      const name = add(li, 'p', 'from', who);
      add(li, 'p', 'job', `${week} in 7 days, ${month} in 30 days`);
      return name;
    };
    row('You', use.you);
    row('On its own (schedules, tasks and watches)', use.itself);
    row(use.others.people ? `Other people (${use.others.people})` : 'Other people', use.others);
    if (use.people.length) {
      add(box, 'h3', '', 'Who else');
      const others = add(box, 'ul', '', '');
      for (const p of use.people) {
        const li = add(others, 'li', '', '');
        // archie keeps no names. Slack has no address for a person that works without knowing their workspace, which isn't kept.
        const who = add(li, 'p', 'from', `${SERVICE[p.surface]} user ${p.guest} `);
        if (p.surface === 'discord') add(who, 'a', '', 'Open their profile', { href: `https://discord.com/users/${encodeURIComponent(p.guest)}`, target: '_blank', rel: 'noopener noreferrer', ariaLabel: `Open the profile of ${p.guest}` });
        add(li, 'p', 'job', `${p.week} in 7 days, ${p.month} in 30 days`);
      }
      if (use.others.people > use.people.length) add(box, 'p', 'job', `These are the ${use.people.length} who used it most.`);
    }
    add(box, 'button', 'quiet small', 'Close', { onclick: () => shut().focus({ preventScroll: true }) });
    return title;
  });
}
const USED_FOR = { message: 'Your messages', schedule: 'A schedule', task: 'A task', watch: 'A watch', event: 'New mail, reviews or meetings', hook: 'A private link', passed: 'A message another bot passed on', guest: 'Other people', join: 'Joining in on its own', check_in: 'Check-ins', suggest: 'Suggestions' };
let forgetUse = () => {}; // empties that box, and drops an answer on its way to it
/** Which bot, and which plan of a bot, uses the person's Claude account the most, looked up when they ask. */
function planUseBox(to) {
  const card = panel(to, 'What uses it', undefined, 'Which bot or schedule used the most in the last 7 days.');
  const part = (share) => (share < 0.01 ? 'under 1%' : `${Math.round(share * 100)}%`);
  const { add, box, ask, shut } = askingBox(card, 'See what uses it', () => ask('/api/plan-use', {}, (use) => use), (use) => {
    box.replaceChildren();
    const title = add(box, 'h3', '', use.bots.length ? `The last ${use.days} days` : 'Nothing counted yet', { tabIndex: -1 });
    if (use.since) add(box, 'p', 'job', `Counted since ${new Date(use.since).toLocaleDateString([], { dateStyle: 'medium' })}, so not yet the full ${use.days} days.`);
    for (const { bot, share, for: what } of use.bots) {
      const b = bot && state.bots.find((x) => x.id === bot);
      const name = b ? b.displayName || b.name : bot ? 'A bot' : 'Bots you deleted';
      add(box, 'h4', '', `${name}: ${part(share)}`);
      add(box, 'progress', '', '', { max: 1, value: share, ariaHidden: 'true' });
      const list = what.length ? add(box, 'ul', '', '') : null;
      for (const w of what) {
        const li = add(list, 'li', '', '');
        const gone = !w.plan && ['schedule', 'task', 'watch', 'event', 'hook'].includes(w.kind);
        add(li, 'p', 'from', w.text ? `${USED_FOR[w.kind]}: ${w.text}` : gone ? `${USED_FOR[w.kind]} that’s gone` : USED_FOR[w.kind]);
        add(li, 'p', 'job', `${part(w.share)}${w.times ? `, ${w.times === 1 ? 'once' : `${w.times} times`}` : ''}`);
      }
    }
    if (use.bots.length) add(box, 'p', 'job', 'Parts of what your bots used together, worked out from how much Claude read and wrote, on your Claude plan and on an API key alike. Claude doesn’t tell archie how much of your limit is left, and what you do in Claude yourself isn’t in here.');
    add(box, 'button', 'quiet small', 'Close', { onclick: () => shut().focus({ preventScroll: true }) });
    return title;
  });
  forgetUse = () => { if (closeNotes.has(shut)) shut(); };
}
/** Why a bot has been quiet, looked up when its owner asks. */
function quietBox(card, b) {
  const add = (to, tag, className, textContent, more = {}) => to.appendChild(Object.assign(document.createElement(tag), { className, textContent, ...more }));
  const box = Object.assign(document.createElement('div'), { className: 'why-quiet' });
  const at = (time) => new Date(time).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  let problem;
  const sayHere = () => { problem = add(box, 'p', 'problem', '', { role: 'alert' }); };
  const shut = () => { box.replaceChildren(); const open = add(box, 'button', 'quiet small', 'Why has it been quiet?', { onclick: ask }); sayHere(); return open; };
  async function ask(e) {
    e.target.disabled = true;
    problem.textContent = '';
    try {
      const why = await call('/api/bots/quiet', { bot: b.name });
      box.replaceChildren();
      const title = add(box, 'h3', '', 'Right now', { tabIndex: -1 });
      for (const text of quietNow(why, at, !!state.paused)) add(box, 'p', 'job', text);
      if (why.last.length) {
        add(box, 'h3', '', 'In the last day');
        const list = add(box, 'ul', '', '');
        for (const l of why.last) add(list, 'li', '', `${at(l.at)}: ${CAME_OF_IT[l.lane][l.what] ?? CAME_OF_IT.either[l.what] ?? CAME_OF_IT[l.lane].failed}`);
      }
      add(box, 'button', 'quiet small', 'Look again', { onclick: ask });
      add(box, 'button', 'quiet small', 'Close', { onclick: () => shut().focus({ preventScroll: true }) });
      sayHere();
      title.focus({ preventScroll: true }); // the button that had the focus is gone
    } catch (err) {
      e.target.disabled = false;
      if (err.code !== 'signed_out') problem.textContent = PROBLEMS[err.code] ?? PROBLEMS.failed;
    }
  }
  shut();
  card.append(box);
}
/** A list its owner asks for with a press, under a button that says label, and that goes away with hideNotes. look: asks for it. draw: shows it, and gives back what gets the focus. */
function askingBox(card, label, look, draw) {
  const add = (to, tag, className, textContent, more = {}) => to.appendChild(Object.assign(document.createElement(tag), { className, textContent, ...more }));
  const box = Object.assign(document.createElement('div'), { className: 'bot-memory' });
  let looks = 0;
  let failed = null;
  const shut = () => { looks++; closeNotes.delete(shut); box.replaceChildren(); return add(box, 'button', 'quiet small', label, { onclick: look }); };
  /** Asks the server, with every button here waiting, then draws what `then` makes of the answer. place: where it says what went wrong. */
  async function ask(path, what, then, place = box) {
    const buttons = [...box.querySelectorAll('button')];
    const from = document.activeElement;
    wait(buttons, true);
    const mine = ++looks;
    closeNotes.add(shut);
    failed?.remove();
    failed = null;
    try {
      const answer = await call(path, what);
      if (mine === looks) draw(then(answer)).focus({ preventScroll: true }); // the button that had the focus is gone
    } catch (err) {
      if (mine !== looks) return;
      wait(buttons, false);
      if (buttons.includes(from) && document.activeElement === document.body) from.focus({ preventScroll: true }); // it lost the focus while it waited
      if (err.code !== 'signed_out') failed = add(place, 'p', 'job', PROBLEMS[err.code] ?? PROBLEMS.failed, { role: 'alert' });
    }
  }
  /** Cancel, with a second press to be sure. what: said to a screen reader. again: draws the list as it was. */
  function cancelButton(li, what, cancel, again, { label = 'Cancel this', sure: question = 'Cancel it for good? ', yes = 'Yes, cancel it' } = {}) {
    const first = add(li, 'button', 'quiet small', label, { ariaLabel: `${label}: ${what}`, onclick: () => {
      first.remove();
      const sure = add(li, 'p', 'job', question, { tabIndex: -1 });
      add(sure, 'button', 'small', yes, { onclick: cancel });
      add(sure, 'button', 'quiet small', 'Keep it', { onclick: () => again().focus({ preventScroll: true }) });
      sure.focus({ preventScroll: true }); // the question, not its button: a key held down would answer it
    } });
  }
  shut();
  card.append(box);
  return { add, box, ask, shut, cancelButton };
}
/** What to do about a service's list, by what came of asking it. */
const NO_LIST = {
  none: (name) => `Its own ${name} app isn’t working, so its channels can’t be listed now.`,
  dm: () => 'It only answers in direct messages in Slack. To let it into channels, change “On Slack, it answers”.',
  account: (name) => `You haven’t linked the ${name} account that you use where this app is, so archie can’t tell which channels you share with it.`,
  failed: (name) => `${name} didn’t give its channels just now. Close this and open it again to try once more.`,
};
const LISTED = 50; // channels shown at once: the rest are found by name
/** What can be chosen for a channel, each doing more than the one before. */
const HERE = ['silent', 'owner', 'mentions', 'usual'];
const HERE_NOW = { silent: 'It reads and says nothing there.', owner: 'It answers only you there. Its rules still work.', mentions: 'It doesn’t join in there unasked. Its rules still work.' };
/** The channels a bot's own apps are in, each with what it does there. Gives back what looks them up. Names come from others, so they are only ever set as text. */
function channelsBox(card, b) {
  const { add, box, ask: send, shut } = askingBox(card, 'See its channels', () => list(), (next) => next());
  let busy = false;
  /** One at a time: what a search draws meanwhile waits too (fill). */
  const ask = async (path, what, then) => {
    busy = true;
    await send(path, what, (answer) => { busy = false; return then(answer); }); // over before it is drawn anew, or nothing there could get the focus
    busy = false;
    wait([...box.querySelectorAll('button')], false);
  };
  let found = null;
  let typed = '';
  const unfolded = new Set(); // channels whose rules are in sight
  /** The Rules window says in how many channels each is off: as it is now, without looking them up again. */
  const counted = ({ rules = [] }) => { wakes = wakes && wakes.map((w) => { const r = rules.find((one) => one.id === w.id); return r ? { ...w, offIn: r.offIn } : w; }); tellRules(); };
  const list = () => ask('/api/bots/channels', { id: b.id }, ({ services }) => { found = services; typed = ''; unfolded.clear(); services.forEach(counted); return draw; });
  const called = (s, c) => (s.service === 'slack' || !c.place ? `#${c.name}` : `#${c.name} in ${c.place}`);
  const keyOf = (s, c) => `${s.service} ${c.id}`;
  const chosenIn = (c) => (c.silent ? 'silent' : c.only ?? 'usual');
  /** Only what makes a difference with its settings as they are, and what was chosen there before. */
  function choicesIn(s, c) {
    const may = b[`${s.service}App`]?.permissions ?? {};
    const now = chosenIn(c);
    return [['usual', 'As everywhere', 'What you chose for all channels'],
      ...may.joins || now === 'mentions' ? [['mentions', 'Only when mentioned', 'It doesn’t join in there. Rules still work']] : [],
      ...may.guests || now === 'owner' ? [['owner', 'Only you', 'Others get no answer. Rules still work']] : [],
      ['silent', 'Silent', 'It reads and says nothing there']];
  }
  /** A service as it stands after a change: another tab may have changed more of it. */
  const take = (s, { now, planned }) => { Object.assign(s, { mark: undefined, listed: undefined, less: undefined, rules: undefined }, now, { planned }); counted(s); };
  /** Without a question, as in the Rules window: it goes there by what its owner said yes to when it was made. */
  async function changeRule(s, c, r, pick) {
    const on = pick.value === 'on';
    if (on === !c.rulesOff?.includes(r.id)) return;
    const still = samePersonStill();
    let saved = false;
    await ask('/api/bots/channels/rule', { id: b.id, service: s.service, channel: c.id, rule: r.id, on, mark: c.mark }, (answer) => {
      saved = true;
      take(s, answer);
      savedHere(b.id, on ? 'The rule is on there.' : 'The rule is off there.');
      return () => draw(`${keyOf(s, c)} ${r.id}`);
    });
    if (still() && !saved && pick.isConnected) { pick.value = on ? 'off' : 'on'; pick.focus({ preventScroll: true }); }
  }
  /** Its rules in one channel, folded away under how many there are. Where it's silent none of them goes. */
  function rulesIn(el, s, c, picks) {
    const off = (r) => !r.enabled || !!c.rulesOff?.includes(r.id);
    const [n, without] = [s.rules.length, s.rules.filter(off).length];
    const more = add(el, 'details', 'more', '', { open: unfolded.has(keyOf(s, c)) });
    more.ontoggle = () => { if (more.open) unfolded.add(keyOf(s, c)); else unfolded.delete(keyOf(s, c)); };
    add(more, 'summary', '', `${n === 1 ? '1 rule' : `${n} rules`}${without ? `, ${n === 1 ? 'off' : `${without} off`} here` : ''}`, { ariaLabel: `Rules in ${called(s, c)}: ${n}, ${without} off here` });
    for (const r of s.rules) {
      const row = add(more, 'div', 'rule-here', '');
      const words = add(row, 'div', 'words', '');
      add(words, 'p', '', ended(ruleText(r.spec)));
      if (!r.enabled) { add(words, 'p', 'status', 'Off everywhere. You turn it on under Rules.'); continue; }
      const pick = dropdown(`In ${called(s, c)}: ${ruleText(r.spec)}`, [['on', 'On here'], ['off', 'Off here']], off(r) ? 'off' : 'on');
      pick.onchange = () => changeRule(s, c, r, pick);
      row.append(pick);
      picks.set(`${keyOf(s, c)} ${r.id}`, pick);
    }
    add(more, 'p', 'job', 'Turned off here, a rule does nothing with what is written here from then on. A reminder it has set, or a message it has passed on, still goes ahead.');
  }
  async function change(s, c, pick) {
    const [was, choice, { mark }] = [chosenIn(c), pick.value, c]; // the mark of what they decide on
    if (choice === was) return;
    const silent = choice === 'silent';
    const back = () => { if (pick.isConnected) { pick.value = was; pick.focus({ preventScroll: true }); } };
    const still = samePersonStill();
    if (HERE.indexOf(choice) > HERE.indexOf(was)) {
      const then = { owner: 'It then answers you there, and nobody else.', mentions: 'It then answers there when it’s mentioned: you, and others if you let them talk to it in its other channels. It doesn’t join in there unasked.' + (was === 'silent' ? '' : ' Its rules still work there.'), usual: 'It then does there what it does in its other channels: it answers others and joins in unasked if you let it.' }[choice];
      const yes = await sure({ title: was === 'silent' ? `Let it speak in ${called(s, c)} again?` : `Let it do more in ${called(s, c)}?`, texts: [[then, was === 'silent' && `Its rules work there again${c.rulesOff ? ', except those you turned off there' : ''}. It can look back at what was written while it was silent.`].filter(Boolean).join(' ')], yes: 'Let it' });
      if (!still()) return;
      if (!yes || !pick.isConnected) { back(); return; }
    }
    let saved = false;
    await ask('/api/bots/channels/choose', { id: b.id, service: s.service, channel: c.id, choice, mark }, (answer) => {
      saved = true;
      take(s, answer);
      savedHere(b.id, 'Saved.');
      return () => draw(keyOf(s, c));
    });
    if (!still()) return;
    if (!saved) back(); // it didn't work: nothing was drawn anew
    else if (silent && s.planned?.count) await unplan(s);
  }
  const foundIn = (s) => (s.channels.length === 1 ? 'The channel found here stays as it is' : `The ${s.channels.length} channels found here stay as they are`);
  const silentHere = (s) => { const [n, all] = [s.channels.filter((c) => c.silent).length, s.channels.length]; return all === 1 ? `${foundIn(s)}${n ? ', silent' : ''}.` : `${foundIn(s)}: ${!n ? 'none' : n === all ? 'all' : n} of them silent.`; };
  /** Every channel that archie didn’t find: the list shows the first ones, and a search any of them. */
  async function changeNew(s, pick) {
    const { listed } = s; // what they decide on
    const silent = pick.value === 'quiet';
    const back = () => { if (pick.isConnected) { pick.value = silent ? 'speak' : 'quiet'; pick.focus({ preventScroll: true }); } };
    const still = samePersonStill();
    if (!silent) {
      const yes = await sure({ title: `Let it speak in new ${SERVICE[s.service]} channels?`, texts: [`It then answers in every channel it’s added to, and in any it’s in already that archie didn’t find here, as it does in its other channels. ${s.channels.length ? silentHere(s) : ''}`.trim()], yes: 'Let it' });
      if (!still()) return;
      if (!yes || !pick.isConnected) { back(); return; }
    }
    let saved = false;
    await ask('/api/bots/channels/new', { id: b.id, service: s.service, silent, listed }, (answer) => {
      saved = true;
      take(s, answer);
      savedHere(b.id, 'Saved.');
      return () => draw(`${s.service} new`);
    });
    if (!still()) return;
    if (!saved) back();
    else if (silent && s.planned?.count) await unplan(s);
  }
  /** Slack sends what was planned there whether or not the bot is silent by then. Said as soon as it is silent, and for as long as there is any. */
  const waits = ({ count, more }) => `${more ? 'At least ' : ''}${count === 1 ? '1 message' : `${count} messages`}`;
  async function unplan(s) {
    const still = samePersonStill();
    const { planned } = s;
    const yes = await sure({ title: 'Cancel what it planned in Slack?', texts: [`${waits(planned)} it planned in Slack will still be sent where it’s silent now. Slack sends ${planned.count === 1 && !planned.more ? 'it' : 'them'} by itself, unless you cancel. One due within a minute goes out anyway. This can’t be undone.`], yes: planned.count === 1 && !planned.more ? 'Cancel it' : 'Cancel them' });
    if (!yes || !still() || s.planned !== planned) return;
    await ask('/api/bots/channels/unplan', { id: b.id, mark: planned.mark }, (now) => {
      s.planned = now.planned;
      const sent = (what) => `Slack may have sent ${what} already.`;
      savedHere(b.id, now.cancelled === now.of ? 'Cancelled.' : now.cancelled ? `${now.cancelled} of ${now.of} cancelled. ${sent('the rest')}` : now.of === 1 ? `It wasn’t cancelled. ${sent('it')}` : `None were cancelled. ${sent('them')}`);
      return () => draw();
    });
  }
  /** Those not on the list are only counted: archie doesn’t tell which they are. */
  async function forget(s) {
    const still = samePersonStill();
    const { mark } = s; // of those they are asked about
    const yes = await sure({ title: s.less ? (s.hidden === 1 ? 'As everywhere in that channel again?' : `As everywhere in those ${s.hidden} channels again?`) : s.hidden === 1 ? 'Let it speak in that channel again?' : `Let it speak in those ${s.hidden} channels again?`, texts: ['archie can’t show which, as you may not be in there any more. Where the bot still is, it then does what it does in its other channels, and its rules work there again.' + (!s.less || !s.newSilent ? '' : s.less === s.hidden ? ' It stays silent in those that count as new.' : ' Of those where it only does less now, it stays silent in any that count as new.')], yes: 'Let it' });
    if (!yes || !still()) return;
    await ask('/api/bots/channels/forget', { id: b.id, service: s.service, mark }, (answer) => {
      take(s, answer);
      savedHere(b.id, 'Saved.');
      return () => draw();
    });
  }
  /** to: the choice that gets the focus: a channel’s, or that for new ones. */
  function draw(to = '') {
    const here = document.activeElement === document.body || box.contains(document.activeElement); // or they went on to something else meanwhile
    box.replaceChildren();
    const shown = found.filter((s) => b[`${s.service}App`] || s.hidden || s.planned || s.newSilent);
    const picks = new Map();
    const title = add(box, 'p', 'job', '', { tabIndex: -1, role: 'status' });
    const rows = shown.flatMap((s) => s.channels.map((c) => [s, c]));
    let find = null;
    if (rows.length > 12) {
      add(box, 'label', '', 'Find a channel', { htmlFor: 'channel-find' });
      find = add(box, 'input', '', '', { id: 'channel-find', type: 'search', maxLength: 100, autocomplete: 'off', value: typed });
    }
    const all = add(box, 'div', 'channel-list', '');
    const fill = () => {
      all.replaceChildren();
      picks.clear();
      const fits = rows.filter(([s, c]) => called(s, c).toLowerCase().includes(typed.trim().toLowerCase()));
      title.textContent = !rows.length ? (shown.some((s) => s.state === 'ok' && !s.lacks.length) && !shown.some((s) => s.hidden) ? 'It isn’t in a channel yet that you are in too. Invite it in Slack or Discord and it shows up here.' : 'No channels to show.')
        : typed.trim() ? `${fits.length} of ${rows.length} channels` : `${rows.length} ${rows.length === 1 ? 'channel' : 'channels'}${rows.some(([, c]) => c.silent) ? `, silent in ${rows.filter(([, c]) => c.silent).length}` : ''}${rows.some(([, c]) => c.only) ? `, less for others in ${rows.filter(([, c]) => c.only).length}` : ''}`;
      const first = fits.sort(([, x], [, y]) => HERE.indexOf(chosenIn(x)) - HERE.indexOf(chosenIn(y)) || x.name.localeCompare(y.name)).slice(0, LISTED);
      for (const s of shown) {
        const its = first.filter(([one]) => one === s);
        const notes = [s.state === 'ok' ? '' : NO_LIST[s.state](SERVICE[s.service]),
          s.lacks.length ? `Its Slack app may not list ${s.lacks.length > 1 ? 'channels' : s.lacks[0] === 'groups:read' ? 'private channels' : 'public channels'}. Add ${s.lacks.join(' and ')} under OAuth & Permissions in the app’s settings on api.slack.com, then reinstall it.` : '',
          s.more ? 'There are more than archie looks through, so some may be missing.' : '',
          s.newSilent && s.state !== 'ok' ? 'It’s silent in new channels.' : ''].filter(Boolean);
        const both = s.state === 'ok' && s.listed; // can it be chosen for new ones?
        if (!its.length && (!(both || notes.length || s.hidden || s.planned) || typed.trim())) continue;
        if (shown.length > 1) add(all, 'h3', '', SERVICE[s.service]);
        if (both && !typed.trim()) {
          const el = add(all, 'div', 'set', '');
          const words = add(el, 'div', 'words', '');
          add(words, 'p', 'name', 'When it’s added to a new channel');
          add(words, 'p', 'status', s.newSilent ? 'Silent in any channel not found here, until you let it speak there.' : '');
          const pick = dropdown(`In new ${SERVICE[s.service]} channels`, [['speak', 'As everywhere', 'It answers as it does in its other channels'], ['quiet', 'Silent', `${s.channels.length ? `${foundIn(s)}. In any other it’s silent` : 'In every channel'} until you let it speak`]], s.newSilent ? 'quiet' : 'speak');
          pick.onchange = () => changeNew(s, pick);
          el.append(pick);
          picks.set(`${s.service} new`, pick);
        }
        for (const [, c] of its) {
          const el = add(all, 'div', 'set', '');
          const words = add(el, 'div', 'words', '');
          add(words, 'p', 'name', called(s, c));
          add(words, 'p', 'status', [c.isNew && 'New.', c.private && 'Private.', HERE_NOW[chosenIn(c)]].filter(Boolean).join(' '));
          const pick = dropdown(`In ${called(s, c)}`, choicesIn(s, c), chosenIn(c));
          pick.onchange = () => change(s, c, pick);
          el.append(pick);
          picks.set(keyOf(s, c), pick);
          if (s.rules?.length && !c.silent) rulesIn(el, s, c, picks);
        }
        for (const text of notes) add(all, 'p', 'job', text);
        if (s.planned && !typed.trim()) {
          add(all, 'p', 'job', s.planned.count === null ? 'Slack didn’t say whether it still has messages planned for channels where it’s silent. Close this and open it again to try once more.'
            : !s.planned.count ? 'It has more messages planned in Slack than archie could look through. Some may still be sent where it’s silent.'
            : `${waits(s.planned)} it planned in Slack will still be sent where it’s silent.`);
          if (s.planned.count) add(all, 'button', 'small', 'Cancel what it planned', { onclick: () => unplan(s) });
        }
        if (s.hidden && !typed.trim()) {
          add(all, 'p', 'job', `It ${s.less ? `${its.length ? 'also ' : ''}does less than elsewhere` : `is ${its.length ? 'also ' : ''}silent`} in ${s.hidden === 1 ? 'a channel that isn’t' : `${s.hidden} channels that aren’t`} on this list now.`);
          if (s.state !== 'failed') add(all, 'button', 'small', s.less ? 'As everywhere there again' : 'Let it speak there again', { onclick: () => forget(s) });
        }
      }
      if (fits.length > first.length) add(all, 'p', 'job', `${fits.length - first.length} more. Type part of a name to find one.`);
      if (busy) wait([...all.querySelectorAll('button')], true);
    };
    fill();
    if (find) find.oninput = () => { typed = find.value; fill(); };
    const how = add(box, 'details', 'more', '');
    add(how, 'summary', '', 'Add it to a channel, or take it out');
    for (const text of ['Slack and Discord decide which channels it’s in, so you do that there.', ...b.slackApp ? ['Slack: write /invite and its name in the channel, or /remove and its name to take it out.'] : [], ...b.discordApp ? ['Discord: give its role “View Channel” in the channel’s permissions, or take that away.'] : []]) add(how, 'p', 'job', text);
    return here ? picks.get(to) ?? title : { focus() {} };
  }
  return async () => {
    shut();
    const looking = add(box, 'p', 'job', 'Looking them up…', { role: 'status' });
    await list();
    looking.remove(); // when that failed: otherwise it is gone already
  };
}
const POINTS = { message: 'Before a message', schedule: 'Before a schedule', task: 'Before a reminder', watch: 'Before a watch', undo: 'Before you went back' };
/** The earlier points a bot's memory and work files can go back to, under a button, as looking wakes the machine. File names come from the bot, so they are only ever set as text. */
function undoBox(card, b) {
  const { add, ask, shut } = askingBox(card, 'See earlier points', () => list(), (next) => next);
  const box = card.lastChild;
  const when = (p) => `${POINTS[p.kind] ?? 'Before it worked'}, ${new Date(p.at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}`;
  const list = () => ask('/api/bots/undo', { id: b.id }, draw);
  const close = () => add(box, 'button', 'quiet small', 'Close', { onclick: () => shut().focus({ preventScroll: true }) });
  function draw({ points }, done = null) {
    box.replaceChildren();
    if (done) add(box, 'p', 'job', done, { role: 'status' });
    const title = add(box, 'h3', '', 'Earlier points', { tabIndex: -1 });
    if (!points.length) add(box, 'p', 'job', 'None yet. The first one is kept when it next works in a direct message or by itself.');
    const all = add(box, 'ul', '', '');
    for (const p of points) {
      const li = add(all, 'li', '', '');
      add(li, 'p', 'from', when(p));
      if (!p.memory || !p.files) add(li, 'p', 'fact', p.memory ? 'Only its memory: its work files were too many or too big to keep.' : 'Only its work files: its memory from then is gone, because you had something forgotten or it was too big to keep.');
      add(li, 'button', 'quiet small', 'See what would change', { ariaLabel: `See what would change: ${when(p)}`, onclick: () => ask('/api/bots/undo/look', { id: b.id, point: p.id }, ({ changes }) => compare(p, changes, points), li) });
    }
    close();
    return title;
  }
  function compare({ id, at, kind }, { back, older, away, more, memory, files, seen }, before, changed = false) {
    const p = { id, at, kind, memory, files }; // what the point has now: its memory may have been forgotten since the list
    const points = before.map((q) => (q.id === id ? p : q));
    box.replaceChildren();
    const title = add(box, 'h3', '', when(p), { tabIndex: -1 });
    const none = !more && !(back.count + older.count + away.count);
    if (none) add(box, 'p', 'job', 'Nothing would change: its files are the same as then.');
    const all = add(box, 'ul', '', '');
    for (const [heading, { paths, count }] of [['Go back to how they were', older], ['Come back', back], ['Go away', away]]) {
      if (!count) continue;
      const li = add(all, 'li', '', '');
      add(li, 'p', 'from', `${heading} (${count})`);
      add(li, 'p', 'fact', [...paths, ...(count > paths.length ? [`and ${count - paths.length} more`] : [])].join('\n'));
    }
    if (more) add(box, 'p', 'job', 'There are more files than this page can compare.');
    if (!none) add(box, 'p', 'job', `This puts back ${p.memory && p.files ? 'its memory and its work files' : p.memory ? 'its memory, not its work files' : 'its work files, not its memory'}. It doesn’t take back messages it sent or things it did with a tool, and it leaves reminders, schedules, settings, what all your bots know, and your latest conversations as they are.`);
    // By the button that was pressed, and scrolled to: a phone may show nothing else of this.
    const warning = changed && add(box, 'p', 'job', 'Nothing was changed: its files are not the same as when you looked. Above is what would change now.', { role: 'status' });
    if (!none) {
      add(box, 'button', 'small', 'Go back to this point', { onclick: () => ask('/api/bots/undo/go', { id: b.id, point: p.id, seen }, (now) => (now.changes ? compare(p, now.changes, points, true) : draw(now, 'Done. If this wasn’t right, go back to the newest point.'))) });
    }
    add(box, 'button', 'quiet small', 'Keep it as it is', { onclick: () => draw({ points }).focus({ preventScroll: true }) });
    if (warning) setTimeout(() => warning.scrollIntoView?.({ block: 'center' })); // once the title has the focus
    return title;
  }
}
/** What a bot has written down for itself, looked at only when its owner asks: that wakes the machine. The bot wrote all of it, so it is only ever set as text. */
function botMemoryBox(card, b, forgotAll) {
  const add = (to, tag, className, textContent, more = {}) => to.appendChild(Object.assign(document.createElement(tag), { className, textContent, ...more }));
  const box = Object.assign(document.createElement('div'), { className: 'bot-memory' });
  const name = b.displayName || b.name;
  let looks = 0;
  const shut = () => { looks++; closeNotes.delete(shut); box.replaceChildren(); return add(box, 'button', 'quiet small', 'See what it remembers', { onclick: () => ask('/api/bots/memory', {}) }); };
  let failed = null;
  /** Asks the server, with every button here waiting, and shows what the bot remembers now. place: where it says how that goes, near the button. row: the one that goes, so the next takes the focus. */
  async function ask(path, what, place = box, row = null) {
    const buttons = [...box.querySelectorAll('button')];
    const from = document.activeElement;
    wait(buttons, true);
    notice();
    const mine = ++looks;
    closeNotes.add(shut);
    failed?.remove();
    failed = null;
    const waiting = add(place, 'p', 'job', 'Looking… This can take a moment if its machine is asleep.', { role: 'status' });
    try {
      const now = await call(path, { id: b.id, ...what });
      if (what.all) forgotAll();
      if (mine !== looks) return;
      const next = draw(now, row);
      if (document.activeElement === document.body) next.focus(); // the button that had the focus is gone, and the person went nowhere else
    } catch (err) {
      if (mine !== looks) return;
      waiting.remove();
      wait(buttons, false);
      if (buttons.includes(from) && document.activeElement === document.body) from.focus(); // it lost the focus while it waited
      if (err.code !== 'signed_out') failed = add(place, 'p', 'job', PROBLEMS[err.code] ?? PROBLEMS.failed, { role: 'alert' });
    }
  }
  const forget = (what, place, row) => ask('/api/bots/memory/forget', what, place, row);
  /** Returns what gets the focus: the entry now at that row, not its button, as a key held down would forget that one too. Without one, the title. */
  function draw({ files, lines, more }, at = null) {
    box.replaceChildren();
    const title = add(box, 'h3', '', `What ${name} remembers`, { tabIndex: -1 });
    const some = files.length + lines.length > 0;
    if (!some && !more) add(box, 'p', 'job', 'Nothing yet.');
    const list = add(box, 'ul', '', '');
    const row = (texts, title, what) => {
      const li = add(list, 'li', '', '', { tabIndex: -1 });
      const n = list.children.length - 1;
      for (const [className, text] of texts) add(li, 'p', className, text);
      add(li, 'button', 'quiet small', 'Forget', { ariaLabel: `Forget: ${title}`, onclick: () => forget(what, li, n) });
    };
    for (const f of files) {
      row([['from', f.path], ...f.lines.map((l) => ['fact', l]), ['fact', f.text === null ? 'This isn’t a text file, so it can’t be shown.' : f.cut ? `${f.text}…` : f.text]], f.path, { file: f.path });
    }
    for (const line of lines) row([['fact', line]], line, { line });
    if (more) add(box, 'p', 'job', 'There is more here than this page can show.');
    // Also without any notes: its conversations go with it, and there can be more of those than their list shows.
    const all = add(box, 'button', 'quiet small', 'Forget everything', { onclick: () => {
      const sure = box.insertBefore(Object.assign(document.createElement('p'), { className: 'job', tabIndex: -1, textContent: `Delete everything ${name} has written down, and everything it remembers of its latest conversations? This can’t be undone. ` }), all); // where it was asked, not below the Close button
      all.remove();
      add(sure, 'button', 'small', 'Yes, forget everything', { onclick: () => forget({ all: true }) });
      add(sure, 'button', 'quiet small', 'Keep it', { onclick: () => { draw({ files, lines, more }); [...box.children].find((el) => el.textContent === 'Forget everything').focus(); } });
      sure.focus(); // the question, not its button: a key held down would answer it
    } });
    add(box, 'p', 'job', 'These are its own notes. Its latest conversations are below. Those and its work files can still contain something you forget here, and it can write it down again. If it is working right now, it may still use it.');
    add(box, 'button', 'quiet small', 'Close', { onclick: () => shut().focus({ preventScroll: true }) });
    return at === null ? title : list.children[Math.min(at, list.children.length - 1)] ?? title;
  }
  shut();
  card.append(box);
}
/** What a bot remembers of its latest conversations: its owner's in full, of what others said only how many. All of it was typed in a chat or came from the bot, so it is only ever set as text. Returns what closes it. */
function talkBox(card, b) {
  const add = (to, tag, className, textContent, more = {}) => to.appendChild(Object.assign(document.createElement(tag), { className, textContent, ...more }));
  const box = Object.assign(document.createElement('div'), { className: 'bot-memory' });
  const name = b.displayName || b.name;
  const at = (time) => new Date(time).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  const long = new Set(); // the places shown in full
  let looks = 0;
  let failed = null;
  const shut = () => { looks++; closeNotes.delete(shut); box.replaceChildren(); return add(box, 'button', 'quiet small', 'See your latest conversations', { onclick: () => ask('/api/bots/talk', { id: b.id }) }); };
  /** Asks the server, with every button here waiting, and shows what is left. place: where it says what went wrong. spot: see draw. */
  async function ask(path, what, place = box, spot = {}) {
    const buttons = [...box.querySelectorAll('button')];
    const from = document.activeElement;
    wait(buttons, true);
    const mine = ++looks;
    closeNotes.add(shut);
    failed?.remove();
    failed = null;
    try {
      const now = await call(path, what);
      if (mine !== looks) return;
      const next = draw(now, spot);
      if (document.activeElement === document.body) next.focus(); // the button that had the focus is gone, and the person went nowhere else
    } catch (err) {
      if (mine !== looks) return;
      wait(buttons, false);
      if (buttons.includes(from) && document.activeElement === document.body) from.focus(); // it lost the focus while it waited
      if (err.code !== 'signed_out') failed = add(place, 'p', 'job', PROBLEMS[err.code] ?? PROBLEMS.failed, { role: 'alert' });
    }
  }
  const forget = (what, place, spot) => ask('/api/bots/talk/forget', { bot: b.id, ...what }, place, spot);
  /** Returns what gets the focus: in spot.place the exchange now at spot.row (not its button, as a key held down would forget that one too), or without a row the button for all of it. Else the title. */
  function draw(now, spot = {}) {
    let next = null;
    const { places, more } = now;
    box.replaceChildren();
    const title = add(box, 'h3', '', `What you and ${name} said lately`, { tabIndex: -1 });
    if (!places.length) add(box, 'p', 'job', 'Nothing yet.');
    for (const { place, surface, channel, own, others } of places) {
      const where = surface ? `${{ slack: 'Slack', discord: 'Discord' }[surface] ?? 'Chat'} channel ${channel}` : 'Your direct messages';
      const part = add(box, 'section', '', '');
      add(part, 'h4', '', where);
      if (others) add(part, 'p', 'job', `${others.count === 1 ? 'One message' : `${others.count} messages`} from other people, or written by ${name} on its own, last on ${at(others.to)}. You can’t read those here.`);
      const list = add(part, 'ul', '', '');
      for (const [row, e] of (long.has(place) ? own : own.slice(0, 5)).entries()) {
        const li = add(list, 'li', '', '', { tabIndex: -1 });
        if (spot.place === place && row <= spot.row) next = li;
        add(li, 'p', 'from', at(e.at));
        if (e.said) add(li, 'p', 'fact', `You: ${e.said}`);
        add(li, 'p', 'fact', `${name}: ${e.answer}`);
        add(li, 'button', 'quiet small', 'Forget', { ariaLabel: `Forget what was said on ${at(e.at)}: ${(e.said ?? e.answer).slice(0, 60)}`, onclick: () => forget({ place, id: e.id }, li, { place, row }) });
      }
      if (own.length > 5 && !long.has(place)) add(part, 'button', 'quiet small', `Show all ${own.length}`, { ariaLabel: `Show all ${own.length}: ${where}`, onclick: () => { long.add(place); draw(now, { place, row: 5 }).focus(); } });
      const all = add(part, 'button', 'quiet small', surface ? 'Forget this channel' : 'Forget all of these', { ariaLabel: `Forget everything said in: ${where}`, onclick: () => {
        all.remove();
        const sure = add(part, 'p', 'job', `Delete everything ${name} remembers from ${surface ? 'this channel, also what others said' : 'your direct messages'}? This can’t be undone. `, { tabIndex: -1 });
        add(sure, 'button', 'small', 'Yes, forget it', { onclick: () => forget({ place, all: true }, part) });
        add(sure, 'button', 'quiet small', 'Keep it', { onclick: () => draw(now, { place }).focus() });
        sure.focus(); // as above
      } });
      if (spot.place === place && spot.row === undefined) next = all;
    }
    if (more) add(box, 'p', 'job', 'There is more here than this page can show. To delete all of it, press See what it remembers above, then Forget everything.');
    add(box, 'p', 'job', 'Its own notes and work files can still contain something you forget here. If it is working right now, it may still use it. The messages in Slack and Discord stay where they are.');
    add(box, 'button', 'quiet small', 'Close', { onclick: () => shut().focus({ preventScroll: true }) });
    return next ?? title;
  }
  shut();
  card.append(box);
  return shut;
}
/** Ready-made answers for a bot's persona. Picking one fills in the text, which can be changed. */
const GREETINGS = ['Hi! What shall we do?', 'Hello! How can I help?', 'Hey, good to see you. What’s on your mind?', 'Good to hear from you. Where shall we start?', 'Ready when you are.'].map((text) => [text, text]);
const OWN = 'own';
/** A dropdown of ready-made texts for a field. "Write my own" shows the field, with what was in it before. none: what an empty field is called. onset: told when the owner picks. */
function readyMade(wrap, input, { choices, none, title, onset }) {
  const pick = dropdown(title, [...(none ? [['', none]] : []), ...choices.map(([name], i) => [String(i), name]), [OWN, 'Write my own']]);
  const at = choices.findIndex(([, text]) => text === input.value.trim());
  pick.value = at >= 0 ? String(at) : none && !input.value.trim() ? '' : OWN;
  let own = pick.value === OWN ? input.value : null;
  let was = pick.value;
  const showField = () => { input.hidden = pick.value !== OWN; };
  pick.onchange = () => {
    if (was === OWN) own = input.value;
    was = pick.value;
    if (was === OWN) input.value = own ?? input.value; else input.value = was === '' ? '' : choices[Number(was)][1];
    showField();
    onset?.();
  };
  showField();
  wrap.append(pick);
}
/** The persona of a bot as a form: what people see (name, avatar) and how it talks (personality, greeting, instructions). */
const personaOf = (b) => ({ displayName: b.displayName ?? '', personality: b.personality ?? '', greeting: b.greeting ?? '', instructions: b.instructions ?? b.job });
function editBot(card, b) {
  const before = personaOf(b);
  const fields = [
    ['displayName', 'Name shown on its messages', before.displayName, 40, false, b.name],
    ['personality', 'Personality', before.personality, 4000, true, 'Warm, short and a little funny.'],
    ['greeting', 'Greeting', before.greeting, 500, false, 'Hi! What shall we do?'],
    ['instructions', 'Its job', before.instructions, 4000, true, ''],
  ];
  const form = Object.assign(document.createElement('form'), { className: 'persona panels' });
  const looks = panel(form, 'Name and picture');
  const talks = panel(form, 'How it talks');
  const inputs = fields.map(([field, label, value, max, long, hint]) => {
    const wrap = Object.assign(document.createElement('label'), { textContent: label });
    const input = Object.assign(document.createElement(long ? 'textarea' : 'input'), { value, maxLength: max, placeholder: hint });
    if (long) input.rows = field === 'instructions' ? 6 : 3;
    input.ariaLabel = label;
    const ready = { personality: { choices: PERSONALITIES, none: 'Nothing special' }, greeting: { choices: GREETINGS, none: 'No set greeting' }, instructions: { choices: state.templates.map((t) => [t.title, t.job]), always: true } }[field];
    if (ready) readyMade(wrap, input, { ...ready, title: label });
    wrap.append(input);
    (field === 'displayName' ? looks : talks).append(wrap);
    return [field, input, value];
  });
  const pictures = fold(looks, `${b.name} picture`, 'Change its picture');
  const drawnPicture = picturePicker(pictures, { figure: b.drawing?.figure, colour: colourOf(b, state.bots.findIndex((one) => one.id === b.id)), onpick: () => { picture.value = ''; } });
  const pictureLabel = Object.assign(document.createElement('label'), { textContent: 'Or a picture of your own (PNG or JPEG, up to 1 MB)' });
  const picture = Object.assign(document.createElement('input'), { type: 'file', accept: 'image/png,image/jpeg', onchange: () => { if (picture.files[0]) drawnPicture.clear(); } });
  pictureLabel.append(picture);
  pictures.append(pictureLabel, Object.assign(document.createElement('p'), { className: 'job', textContent: 'Slack shows its picture; Discord can’t, unless the bot has its own app there. The picture is public at its own address and may stay cached for up to an hour after you change it.' }));
  const save = Object.assign(document.createElement('button'), { type: 'submit', className: 'small', textContent: 'Save' });
  const cancel = Object.assign(document.createElement('button'), { type: 'button', className: 'quiet small', textContent: 'Undo changes', onclick: () => { stale(); render(); } });
  talks.append(Object.assign(document.createElement('p'), { className: 'job', textContent: 'This is how it is with everybody, if you let others talk to it too. With others it doesn’t use its memory or your private chats with it, only what is said in that conversation. So write here what should count with them.' }));
  const row = Object.assign(document.createElement('div'), { className: 'row' });
  row.append(save, cancel);
  form.append(row);
  form.onsubmit = async (e) => {
    e.preventDefault();
    const changes = Object.fromEntries(inputs.filter(([, input, was]) => input.value.trim() !== was.trim()).map(([field, input]) => [field, input.value]));
    const file = picture.files[0];
    if (!Object.keys(changes).length && !file && !drawnPicture.changed()) { cancel.click(); return; }
    afresh();
    save.disabled = true;
    try {
      if (Object.keys(changes).length) await call('/api/bots/persona', { bot: b.name, ...changes });
      if (file) {
        if (file.size > 1024 * 1024) throw Object.assign(new Error('image_too_big'), { code: 'image_too_big' });
        const bytes = new Uint8Array(await file.arrayBuffer());
        let text = '';
        for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        await call('/api/bots/avatar', { bot: b.name, image: btoa(text) });
      } else if (drawnPicture.changed()) await call('/api/bots/avatar', { bot: b.name, ...drawnPicture.choice() });
      stale();
      await refresh();
      /** Its words as they were. The server compares them with what was sent here and puts nothing back over a later change. A picture isn't kept, so that one has no way back. */
      const fits = new TextEncoder().encode(JSON.stringify([changes, before])).length < 30_000; // both go in one request, which holds 32 KB
      const back = async () => {
        let late = false;
        await savedBy(async () => {
          const old = Object.fromEntries(Object.keys(changes).map((field) => [field, before[field]]));
          try { await call('/api/bots/persona', { id: b.id, ...old, was: changes }); } catch (err) { if (err.code !== 'changed_since') throw err; late = true; }
          stale();
        }, () => (late ? 'Nothing was put back: it changed in the meantime.' : 'Put back.'));
      };
      savedHere(b.id, `Saved. ${('displayName' in changes ? changes.displayName.trim() : b.displayName) || b.name} uses it from its next message.`, !file && !drawnPicture.changed() && fits && back);
    } catch (err) {
      save.disabled = false;
      problem(err.code);
    }
  };
  card.append(form);
}

function makeBot(bot = null) {
  dropShared();
  finishing = bot?.name ?? null;
  formFor = bot?.id ?? null;
  want = 'bot';
  newPicture = newVoice = newWeb = null;
  dropFile();
  notice();
  $('bot-name').value = '';
  render();
  fillBot(bot ? '' : (state.templates.find((t) => !state.bots.some((b) => b.name === t.id)) ?? { id: '' }).id, bot);
  render(); // with the picture of that kind
}

function renderReady() {
  const { claude, chats: [chat], bots, signInOpen } = state;
  const { title, url } = CHATS[chat?.surface] ?? { title: 'your chat app' };
  const can = claude.signedIn && signInOpen;
  $('ready-title').textContent = `${made.name} is ready`;
  $('ready-text').textContent = can ? `Open ${title} and send archie a direct message. Start it with the bot’s name, like this:`
    : signInOpen ? 'It can answer once you’ve signed in to Claude. Then start your message with its name, like this:'
    : 'It can answer once signing in to Claude opens. Then start your message with its name, like this:';
  $('ready-say').textContent = `${made.name}, ${EXAMPLES[made.template] ?? EXAMPLES['']}`;
  const { needs } = state.templates.find((t) => t.id === made.template) ?? {};
  $('ready-needs').textContent = needs ?? '';
  show('ready-needs', !!needs);
  show('ready-open', can && !!url);
  if (url) { $('ready-open').href = url(chat.workspaceId); $('ready-open').textContent = `Open ${title}`; }
  show('ready-more', roomForMore());
  const i = Math.max(0, bots.findIndex((b) => b.name === made.name));
  const { colour } = look(i);
  draw('ready-figure', face(bots[i], i));
  return colour;
}

const all = (words) => new Intl.ListFormat('en').format(words);
/** One chat account, so that it can't be taken for another with the same name. The saved name is that of the first one. */
const chatAccount = ({ surface, workspaceId, id }, name) => `${name ? `${name} on ` : ''}${CHATS[surface]?.title ?? surface}: ${surface === 'slack' ? `member ID ${id}, workspace ID ${workspaceId}` : `user ID ${id}`}`;
function renderDelete() {
  const { bots, chats, claude, name } = state;
  const where = all(chats.map((c) => CHATS[c.surface]?.title ?? c.surface));
  $('delete-text').textContent = chats.length > 1 ? 'This deletes the one archie account that all of these use:' : 'This deletes the archie account of:';
  const lines = chats.map((c, i) => chatAccount(c, i ? null : name));
  if (lines.join('\n') !== [...$('delete-chats').children].map((li) => li.textContent).join('\n')) {
    $('delete-words').value = ''; // typed for another list
    $('delete-chats').replaceChildren(...lines.map((textContent) => Object.assign(document.createElement('li'), { textContent })));
  }
  $('delete-others').textContent = 'If you use archie from a chat account that isn’t listed here, that one is separate and stays.';
  signInAgain($('delete-again'), 'Deleting the account');
  $('delete-bots').textContent = bots.length ? `${all(bots.map((b) => b.displayName || b.name))}: ${bots.length > 1 ? 'their jobs' : 'its job'}, the chats archie keeps, and anything set to wake ${bots.length > 1 ? 'them' : 'it'}. Work going on now stops.`
    : 'Everything archie keeps about you. You have no bots.';
  $('delete-posts').textContent = `Messages already posted in ${where}.`;
  $('delete-claude').textContent = `Your own Claude account. ${signOutOfClaude(claude)}`;
  const names = tools?.list?.map((t) => t.name);
  $('delete-tools').textContent = names?.length ? `The connection to your tools (${all(names)}), with any key or sign-in archie has for them.` : 'The connection to any tools of yours, with any key or sign-in archie has for them.';
  for (const id of ['delete-tools', 'delete-companies']) show(id, !names || names.length > 0);
  draw('delete-figure', figures.asleep);
  return 'coral';
}
/** Deleting the saved login may not end the sign-in on Claude's side, so the person does that there. */
const signOutOfClaude = ({ auth }) => (auth === 'api_key' ? 'If you made the API key just for archie, delete it in the Claude Console too. ' : '')
  + 'If you signed in with your Claude plan, sign archie out in Claude’s settings too: deleting your account here may not end that sign-in.';

const openSettings = (b, at = null) => {
  want = 'settings';
  setting = b.name;
  part = at ?? 'look';
  pressed = at ?? null;
  saved();
  failure = finishing = null;
  if (at) $('settings-body').dataset.open = 'yes'; else delete $('settings-body').dataset.open;
  notice();
  render();
};
/** Search in what was said with the bots. Only while it is known whose session this is. */
function renderFind() {
  show('find-here', !!state.chat);
  if (known) finds.show(state.bots.filter((b) => b.ready)); else finds.hide();
  return 'paper';
}
const openFind = () => { want = 'find'; failure = finishing = null; notice(); render(); };
const openFeed = () => { want = 'feed'; failure = finishing = null; notice(); render(); };
const openKnow = () => { want = 'know'; failure = finishing = null; notice(); render(); };
const openPlans = (b) => { want = 'plans'; setting = b.name; plan = {}; failure = finishing = null; notice(); render(); };
const openChat = (b) => { want = 'chat'; setting = b.name; failure = finishing = null; notice(); render(); };
/** What a press on a bot opens: the chat with it, where there is one. */
const openBot = (b) => (state.chat ? openChat(b) : openSettings(b));
function renderHome() {
  const { machine, claude, bots, signInOpen } = state;
  const [text, button, run] = machine === 'starting' ? [atWork()]
    : state.paused ? ['All your bots are paused. They don’t answer, and nothing starts by itself.', 'Turn them back on', pauseAll]
    : machine === 'old' ? ['Your machine needs an update. Your bots and their files stay.', 'Update my machine', provision]
    : machine === 'failed' ? ['Updating your machine didn’t work. Try again; it picks up where it stopped.', 'Try again', provision]
    : !signInOpen ? [PROBLEMS.gate_closed]
    : !claude.signedIn ? ['Your bots can’t answer until you sign in to Claude.', 'Sign in to Claude', () => { want = 'claude'; render(); }] : [];
  show('home-alert', !!text);
  $('home-alert-text').textContent = text ?? '';
  show('home-alert-do', !!button);
  $('home-alert-do').textContent = button ?? '';
  $('home-alert-do').onclick = run ?? null;

  const chats = [...new Set(state.chats.map((x) => CHATS[x.surface]?.title).filter(Boolean))];
  $('home-lead').textContent = state.chat ? `Press one to talk to it.${chats.length ? ` You can write to them in ${chats.join(' and ')} too.` : ''}`
    : `Press one to see and change everything about it.${chats.length ? ` You write to them in ${chats.join(' and ')}.` : ''}`;
  renderComing();
  const now = JSON.stringify([bots, machine]);
  const wakesShown = () => { [...$('bots').querySelectorAll('.wakes')].forEach((p, i) => { p.textContent = bots[i].ready ? wakeText(bots[i].id) : 'Not finished yet'; }); return 'paper'; };
  if ($('bots').dataset.drawn === now) return wakesShown(); // keeps the place of someone who is reading or tabbing
  $('bots').dataset.drawn = now;
  const add = (to, tag, className, textContent) => to.appendChild(Object.assign(document.createElement(tag), { className, textContent }));
  $('bots').replaceChildren(...bots.map((b, i) => {
    const card = Object.assign(document.createElement('article'), { className: `bot ${colourOf(b, i)}` });
    const title = add(card, 'h2', '', '');
    const run = b.ready ? () => openBot(b) : machine === 'ready' ? () => makeBot(b) : null;
    if (run) {
      const open = add(title, 'button', 'open', b.displayName || b.name); // all of the card is its button
      if (!b.ready) open.ariaLabel = `Finish ${b.name}`;
      open.onclick = run;
    } else title.textContent = b.displayName || b.name;
    add(card, 'p', 'wakes', '');
    if (b.job) add(card, 'p', 'job', b.job);
    for (const [where, app] of b.ready ? [['Discord', b.discordApp], ['Slack', b.slackApp]] : []) {
      if (app && (app.status !== 'ok' || app.public)) add(card, 'p', 'trouble', `${where}: ${appStatus(app)}`);
    }
    add(card, 'div', 'who', '').innerHTML = b.ready ? character(b, i) : figures.asleep;
    return card;
  }));
  if (roomForMore() && machine === 'ready') {
    const card = Object.assign(document.createElement('article'), { className: 'bot new' });
    add(card, 'h2', '', state.maxBots === null ? 'Room for more' : state.maxBots - bots.length > 1 ? `Room for ${state.maxBots - bots.length} more` : 'Room for one more');
    add(card, 'p', '', 'Pick a face, a name and a way of talking.');
    add(card, 'button', 'open small quiet', 'Make another bot').onclick = () => makeBot();
    $('bots').append(card);
  }
  return wakesShown();
}

const AGAIN = 'archie-again'; // what they were at when they went to sign in again
/** Off to that service to sign in: with an account they have, or with the one to add. */
const toAccount = (surface) => () => act(async () => {
  const { url } = await call('/api/accounts/start', { surface });
  sessionStorage.setItem(AGAIN, want === 'delete' ? 'delete' : 'accounts');
  location.assign(url);
});
/** What some things ask for first, when the last sign-in is over two hours ago. what: the thing. Drawn anew only when it changes. */
function signInAgain(to, what) {
  const { fresh = true, again = [] } = state.accounts ?? {};
  const drawn = JSON.stringify([fresh, again]);
  if (to.dataset.drawn === drawn) return;
  to.dataset.drawn = drawn;
  to.replaceChildren();
  if (fresh) return;
  const box = panel(to, 'Sign in again first', undefined, `${what} takes a sign-in from the last two hours, in case somebody else has your device.`);
  for (const surface of again) box.append(Object.assign(document.createElement('button'), { className: 'small', textContent: `Sign in with ${CHATS[surface].title}`, onclick: toAccount(surface) }));
}
/** The chat accounts this person uses archie from. Everything about them is in this one container. */
function renderAccounts() {
  const to = $('chat-accounts');
  const { chats, accounts = {} } = state;
  const { add: more = [], kept = null, here = null, fresh = true } = accounts;
  const drawn = JSON.stringify([chats, accounts]);
  if (to.dataset.drawn === drawn) return; // keeps a question that is open
  to.dataset.drawn = drawn;
  to.replaceChildren();
  const add = (into, tag, className, textContent, o = {}) => into.appendChild(Object.assign(document.createElement(tag), { className, textContent, ...o }));
  if (!fresh) signInAgain(add(to, 'div', '', ''), 'Adding or disconnecting an account');
  for (const c of chats) {
    const service = CHATS[c.surface]?.title ?? c.surface;
    const key = `${c.surface}:${c.id}`;
    const box = panel(to, service, undefined, c.name || `Account ${c.id}`);
    if (key === here) add(box, 'p', 'job', 'You signed in here with this one.');
    if (key === kept) add(box, 'p', 'job', 'archie knows you as its owner by this account, so it stays.');
    else if (chats.length > 1 && fresh) {
      const first = add(box, 'button', 'quiet small', 'Disconnect', { ariaLabel: `Disconnect ${service}`, onclick: () => {
        first.remove();
        const sure = add(box, 'p', 'job', `Bots stop answering you in this ${service} account, and anything they send you by themselves goes to your other one. Your bots and what they know stay.${key === here ? ' You are signed out here.' : ''} `, { tabIndex: -1 });
        add(sure, 'button', 'small', 'Yes, disconnect it', { onclick: () => disconnect(c, service) });
        add(sure, 'button', 'quiet small', 'Keep it', { onclick: () => { delete to.dataset.drawn; renderAccounts(); to.querySelector('button')?.focus(); } });
        sure.focus({ preventScroll: true }); // the question, not its button: a key held down would answer it
      } });
    }
  }
  if (!fresh) return;
  for (const surface of more) {
    const service = CHATS[surface].title;
    const box = panel(to, service, undefined, `Not added. Sign in to ${service}, and your bots answer you there too. You are asked once more before it is added.`);
    add(box, 'button', 'small', `Add ${service}`, { onclick: toAccount(surface) });
  }
}
const disconnect = ({ surface, workspaceId, id }, service) => act(async () => {
  const { signedOut: out } = await call('/api/accounts/disconnect', { surface, workspaceId, id });
  if (!out) { notice(`${service} is disconnected.`, true); return; }
  signedOut(`${service} is disconnected, and you signed in here with it. To sign in with your other account, write /archie sign-in there.`, 'You’re signed out.');
  tabs.postMessage('ended');
});
/** The owner's chat with one bot. */
function renderChat() {
  const index = state.bots.findIndex((x) => x.name === setting);
  const b = state.bots[index];
  const name = b.displayName || b.name;
  $('chat-title').textContent = `Chat with ${name}`;
  $('chat-name').textContent = name;
  draw('chat-figure', character(b, index));
  const letters = [...name];
  $('chat-text').placeholder = `Message ${letters.length > 18 ? `${letters.slice(0, 16).join('').trimEnd()}…` : name}`; // one line on a phone
  $('chat-empty').textContent = `Write to ${name} here like in Slack or Discord. It has the same memory and tools, and you can send it pictures and files.`;
  if (known) chat.show({ id: b.id, name }); else chat.hide(known === false); // what is in it may be somebody else's by now
  return colourOf(b, index);
}

/** What the bots did in the last days. Only while it is known whose session this is. */
function renderFeed() {
  if (known) feed.show(state.bots.filter((b) => b.ready)); else feed.hide();
  return 'paper';
}

/** One line of a list on home: all of it is a button. */
function line(title, text, run, first = null) {
  const make = (tag, className, textContent) => Object.assign(document.createElement(tag), { className, textContent });
  const button = Object.assign(document.createElement('button'), { onclick: run });
  const words = make('span', 'words', '');
  words.append(make('span', 'name', title), make('span', 'status', text));
  button.append(...first ? [first] : [], words);
  const li = document.createElement('li');
  li.append(button);
  return li;
}
/** What archie looks at every now and then to wake a bot, without a time that it comes at. */
const looksFor = (t) => t.kind === 'watch' || t.kind === 'event';
/** "When new mail from Ana arrives in your Gmail": what one of these waits for. The same as eventWords() in packages/triggers/src/events.js. */
const eventText = ({ what, from, word, minutes }) => (what === 'mail' ? `When new mail${from ? ` from ${from}` : ''}${word ? ` with “${word}” in its subject` : ''} arrives in your Gmail`
  : what === 'review' ? 'When somebody asks for your review on GitHub' : `${minutes} minutes before a meeting in your Google Calendar`);
/** The words that a page is watched for, if it is for some. */
const forWords = ({ words }) => (words?.length ? ` for ${words.map((w) => `“${w}”`).join(' or ')}` : '');
/** What a rule waits for and does. The same as ruleWords() in packages/triggers/src/rules.js, as the page says it. */
const LATER = { hour: 'an hour later', tomorrow: 'the next day', monday: 'the next Monday' };
const hearsAll = ({ on }) => ['channel', 'channel-about', 'channel-pass'].includes(on);
const passedTo = (bot) => { const now = state.bots.find((b) => b.id === bot.id); return now ? now.displayName || now.name : `${bot.name}, a bot you deleted`; };
const ruleText = ({ on, app, who, words, about, do: act, reply, later, bot, job }) => `When ${who === 'others' ? 'anyone but you' : 'anyone'} writes ${hearsAll({ on }) ? `in a ${SERVICE[app]} channel it is in, to it or not${words.length || about ? ',' : ''}` : 'to it in a channel'}${words.length ? ` with ${words.map((w) => `“${w}”`).join(' or ')} in it` : ''}${about ? `${words.length ? ' and' : ''} about “${about}”, as Claude judges it` : ''}, ${act === 'reply' ? `it replies there with “${reply}”` : act === 'remind' ? `it reminds you ${LATER[later]}` : act === 'pass' ? `it passes it on to ${passedTo(bot)}${job ? `, to do this: “${job}”` : ''}` : 'archie messages you what they wrote'}`;
/** As a sentence of its own, also when it ends with words that have their own full stop. */
const ended = (text) => (/[.!?]”?$/.test(text) ? text : `${text}.`);
/** What a rule's owner has to know about it besides: what keeps it from working, when it last couldn't, and who sees what it does. */
function ruleFacts(b, { spec, enabled, missedAt, offIn }) {
  const slackHears = b.slackApp?.status === 'ok' && !!b.slackApp.permissions?.channels;
  const discordHears = b.discordApp?.status === 'ok';
  const gone = spec.do === 'pass' && !state.bots.some((x) => x.id === spec.bot.id);
  // A rule on every message is for one app. What that one needs: to hear anything at all, or else to be sent every message.
  const first = !hearsAll(spec) ? !discordHears && !slackHears && 'its own Discord app, or its own Slack app with channels on'
    : spec.app === 'discord' ? !discordHears && 'its own Discord app' : !slackHears && 'its own Slack app with channels on';
  const every = hearsAll(spec) && (spec.app === 'discord' ? 'Needs Message Content Intent, on the Bot tab of its app in Discord’s developer portal. Until that is on, it only hears messages that mention it'
    : 'Its Slack app has to be sent every message: what to add is in What to know under “On Slack, it joins in unasked”, which can stay off');
  return [enabled && (first ? `Can’t hear channels right now: it needs ${first}` : state.paused && 'Paused with all your bots'), enabled && !first && every,
    offIn > 0 && `Off in ${offIn === 1 ? '1 channel' : `${offIn} channels`}, as you chose under Channels`,
    missedAt && `Couldn’t ${spec.about ? 'tell what a message is about, or ' : ''}${spec.do === 'remind' ? 'set a reminder' : spec.do === 'reply' ? 'send a reply' : spec.do === 'pass' ? 'pass one on' : 'send you one'}, or held it back, on ${new Date(missedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}`,
    spec.do === 'reply' ? 'Everyone in that channel can read it' : gone ? 'That bot is gone, so nothing can be passed on to it' : spec.do === 'pass' ? 'That bot answers in your direct messages with it' : 'Arrives in your direct messages'].filter(Boolean);
}
let tellRules = () => {}; // brings them up to date, and takes them off the page
/** The rule that is being made or changed, which stays when that bot's page is drawn afresh: bot, draft (what is chosen and typed; null: none), old (the one it is to take the place of: its id, whether it is on, and what would be sent for it as it is; null: none), wrong, at (`changes` then: what somebody typed is gone for whoever comes after them),
 *  fresh (the one just made, until the list has it), and draw and find, of the window as it is now. */
let making = null;
/** A bot's rules, each on or off, in a window of its page. Gives back what brings them up to date: they are looked up apart from the bot. It is given the line under Rules on the page itself. Their words were typed in a chat, so they are only ever set as text. */
function rulesBox(card, b) {
  const list = into(card, 'div', 'channel-list', '');
  const maker = into(card, 'div', 'rule-new', '');
  const more = fold(card, `${b.name} rules`, 'What to know');
  for (const text of ['What other people write can set a rule off. It can never make, change or stop one.',
    'archie looks for the words itself and does what the rule says, to the letter, without your Claude plan. Only what a message is about is judged by Claude, and a bot that is passed something answers with Claude.',
    'Everyone who writes there counts, also those it doesn’t answer. What they wrote is only shown, judged or passed on where archie can make sure that you can read that channel: on Slack its app needs channels:read for that, and groups:read for private channels.',
    'A reminder has a link to the message, and not what it says. Rules set at most 10 reminders a day.',
    'One rule goes off at most 20 times an hour, and all your rules together 100 times a day. What is held back after that isn’t sent later. A bot can have 10 rules.']) into(more, 'p', 'job', text);
  if (!making || making.bot !== b.id) making = { bot: b.id, draft: null, old: null, wrong: '', at: changes, fresh: null };
  const mine = making;
  mine.draw = drawMaker;
  mine.find = (key) => [...list.querySelectorAll('[data-key]'), ...maker.querySelectorAll('[data-key]')].find((el) => el.dataset.key === key);
  const find = (key) => mine.find(key); // in the window as it is then
  /** The keyboard goes there if it lost its place, and to the top of the window if that isn't there. */
  const lead = (el) => { if ($('sheet').open && [document.body, $('sheet-title')].includes(document.activeElement)) (el ?? $('sheet-title')).focus({ preventScroll: true }); };
  /** Does it, and says so. One that is gone already, cancelled in a chat say, is taken off the list. */
  async function change(t, what, text, undo, then) {
    let gone = false;
    await savedBy(async () => {
      try {
        const { ok, error } = await call(`/api/triggers/${what}`, { id: t.id, kind: 'rule' });
        if (!ok && error !== 'not_found') throw Object.assign(new Error(), { code: 'failed' });
        gone = !ok;
        wakes = wakes && (gone || what === 'delete' ? wakes.filter((w) => w.id !== t.id) : wakes.map((w) => (w.id === t.id ? { ...w, enabled: what === 'resume' } : w)));
      } finally { delete list.dataset.drawn; }
      return !gone;
    }, () => (gone && what !== 'delete' ? 'That rule is gone already.' : text), undo);
    lead(find(then)); // it was drawn afresh
  }
  const turn = (t, on, back = false) => change(t, on ? 'resume' : 'pause', back ? 'Put back.' : on ? 'The rule is on.' : 'The rule is off.', back ? null : () => turn(t, !on, true), `on ${t.id}`);
  async function remove(t) {
    const still = samePersonStill();
    const yes = await sure({ title: 'Delete this rule?', texts: [ended(ruleText(t.spec))], yes: 'Yes, delete it', typed: true });
    if (yes && still()) await change(t, 'delete', 'The rule is deleted.');
    else lead(find(`delete ${t.id}`));
  }
  const others = () => state.bots.filter((x) => x.ready && x.id !== b.id);
  const hears = () => ({ slack: b.slackApp?.status === 'ok' && !!b.slackApp.permissions?.channels, discord: b.discordApp?.status === 'ok' });
  /** The fields that are sent, and no others: the server makes the rule from them, with the same checks as for one from the chat. */
  const sent = ({ when, who, which, words, about, do: act, reply, later, pass, job }) => ({
    botId: b.id, on: when === 'mention' ? 'mention' : 'channel', ...(when !== 'mention' && { app: when }), who,
    words: ['words', 'both'].includes(which) ? words.split(',').map((w) => w.trim()).filter(Boolean) : [], ...(['about', 'both'].includes(which) && { about: about.trim() }),
    do: act, ...(act === 'reply' && { reply: reply.trim() }), ...(act === 'remind' && { later }), ...(act === 'pass' && { pass, ...(job.trim() && { job: job.trim() }) }),
  });
  /** A saved one as the form has it. */
  const drafted = ({ on, app, who, words, about, do: act, reply, later, bot, job }) => ({
    when: hearsAll({ on }) ? app : 'mention', who, which: words.length ? (about ? 'both' : 'words') : about ? 'about' : 'all', words: words.join(', '), about: about ?? '',
    do: act, reply: reply ?? '', later: later ?? 'hour', pass: bot?.id ?? others()[0]?.id, job: job ?? '',
  });
  const specOf = ({ pass, ...o }) => ({ ...o, ...(pass && { bot: others().find((x) => x.id === pass) ?? { id: pass, name: 'a bot' } }) });
  /** What it will do, and what there is to know about that, while it is being made. */
  const told = () => {
    const o = sent(mine.draft);
    const spec = { ...specOf(o), ...(['words', 'both'].includes(mine.draft.which) && !o.words.length && { words: ['…'] }), ...(o.about === '' && { about: '…' }), ...(o.reply === '' && { reply: '…' }) };
    return [ended(ruleText(spec)), ...ruleFacts(b, { spec, enabled: true }).map(ended), ...[
      mine.old && !mine.old.enabled && 'It’s off, and stays off until you turn it on.',
      o.about !== undefined && 'Claude reads each message that fits the rest and says yes or no. It can be wrong, and each one uses your Claude plan.',
      o.do === 'reply' && 'If it also answers that message itself, they get both.',
      o.do === 'pass' && 'The other bot works on it without its notes, files and tools. Each one uses your Claude plan.',
      o.do === 'pass' && !b.handsOff && 'First turn on “Passes work to your other bots”, under By itself on this bot’s page.'].filter(Boolean)];
  };
  const missing = ({ words, about, reply }) => (['words', 'both'].includes(mine.draft.which) && !words.length ? 'Write the words it should look for.' : about === '' ? 'Write what it should be about.' : reply === '' ? 'Write what it should reply.' : '');
  async function start() {
    const { draft, old } = mine;
    const body = sent(draft);
    mine.wrong = missing(body);
    if (mine.wrong) { mine.draw(true); return; }
    if (old && JSON.stringify(body) === JSON.stringify(old.body)) { shut(); return; } // nothing was changed
    const still = samePersonStill();
    const from = document.activeElement?.dataset.key;
    const back = () => lead(find(from) ?? find('rule start'));
    // Somebody else, or another bot, gets to see something by it: asked once more.
    if (['reply', 'pass'].includes(body.do) && !await sure({ title: old ? 'Change this rule?' : 'Start this rule?', texts: told(), yes: old ? 'Yes, change it' : 'Yes, start it', typed: true })) { back(); return; }
    if (!still() || mine.draft !== draft) return;
    let id = null;
    saved();
    await act(async () => {
      const answer = await (old ? replace(old.id, old.enabled, body) : call('/api/rules/create', body)).catch((err) => {
        if (err.code !== 'rule_turned' || mine.old !== old) throw err;
        mine.old = { ...old, enabled: !old.enabled }; // what is said, and asked, goes by that from now on
        return { message: PROBLEMS.rule_turned };
      });
      if (answer.ok) { id = answer.id; if (old) swapped(old.id, id, body); mine.draft = mine.old = null; } else mine.wrong = answer.message ?? PROBLEMS.failed;
    });
    if (!still()) return;
    mine.draw(true);
    if (!id) { back(); return; }
    savedHere(b.id, !old ? 'The rule is on.' : old.enabled ? 'The rule is changed.' : 'The rule is changed, and still off.', () => (old ? putBack(id, old.enabled, old.body) : change({ id }, 'delete', 'Taken back.')));
    mine.fresh = id;
    toFresh();
  }
  /** The list has the new one at once, in the place of the old one, until it is looked up again. */
  const swapped = (from, id, body) => { wakes = wakes && wakes.map((w) => (w.id === from ? { ...w, id, spec: specOf(body), missedAt: null } : w)); delete list.dataset.drawn; };
  /** on: whether it is on, as its owner was told. If that isn't so any more, nothing is saved and the list shows how it is. */
  const replace = (id, on, body) => call('/api/rules/change', { id, enabled: on, ...body }).catch((err) => {
    if (err.code === 'rule_turned') { wakes = wakes && wakes.map((w) => (w.id === id ? { ...w, enabled: !on } : w)); delete list.dataset.drawn; }
    throw err;
  });
  /** What it was before is what its owner had already, so nothing is asked: only while it is on or off as it was then. */
  async function putBack(from, on, body) {
    const still = samePersonStill();
    let id = null;
    let wrong = '';
    await savedBy(async () => {
      const answer = await replace(from, on, body);
      if (answer.ok) { id = answer.id; swapped(from, id, body); } else wrong = answer.message ?? PROBLEMS.failed;
    }, () => wrong || 'Put back.', null);
    if (!still() || !id) return;
    mine.fresh = id;
    toFresh();
  }
  /** Closes the form without saving, and goes back to what it was opened with. */
  function shut() {
    const { old } = mine;
    Object.assign(mine, { draft: null, old: null, wrong: '' });
    mine.draw();
    (find(old ? `change ${old.id}` : 'rule add') ?? $('sheet-title')).focus();
  }
  /** The list is looked up by itself, so the new one may come a moment later: who didn't go on meanwhile goes to it. */
  function toFresh() {
    const el = mine.fresh && find(`on ${mine.fresh}`);
    if (!el) return;
    mine.fresh = null;
    lead(el);
  }
  /** Under the list: the button, or what it opens. The form has the window to itself, so that it is never in doubt which rule it is for. Typing changes only the words above it, so nobody loses their place. */
  function drawMaker(afresh = false) {
    if (mine.at !== changes) Object.assign(mine, { at: changes, draft: null, old: null, fresh: null, wrong: '' });
    const { draft, wrong } = mine;
    const its = comingShown && wakes ? wakes.filter((t) => t.kind === 'rule' && t.botId === b.id).length : null;
    const { slack, discord } = hears();
    const now = JSON.stringify([its, slack, discord, b.handsOff, state?.rulesPass, state && others().map((x) => [x.id, x.displayName || x.name]), !!draft, mine.old?.id, draft && [draft.when, draft.who, draft.which, draft.do, draft.later, draft.pass], wrong]);
    if (!afresh && maker.dataset.drawn === now) return;
    const held = maker.contains(document.activeElement) ? document.activeElement.dataset.key : null;
    maker.dataset.drawn = now;
    maker.replaceChildren();
    list.hidden = its !== null && (slack || discord) && !!draft;
    if (its === null) { if (held) $('sheet-title').focus({ preventScroll: true }); return; }
    if (!slack && !discord) { into(maker, 'p', 'job', 'To make or change one here, it needs its own Discord app, or its own Slack app with channels on. Both are set up under Other people.'); return; }
    if (!draft) {
      if (its >= 10) { into(maker, 'p', 'job', PROBLEMS.too_many_rules); return; }
      into(maker, 'button', 'small', 'Add a rule', { type: 'button', onclick: () => {
        mine.draft = { when: 'mention', who: 'anyone', which: 'words', words: '', about: '', do: 'message', reply: '', later: 'hour', pass: others()[0]?.id, job: '' };
        mine.wrong = '';
        drawMaker();
        find('rule when')?.focus();
      } }).dataset.key = 'rule add';
    } else {
      into(maker, 'p', 'name', mine.old ? 'Change this rule' : 'New rule');
      const form = into(maker, 'form', '', '', { noValidate: true });
      const says = into(form, 'div', 'rule-says', '');
      const tell = () => { says.replaceChildren(); for (const [i, text] of told().entries()) into(says, 'p', i ? 'status' : 'name', text); };
      const pick = (title, key, choices) => {
        into(form, 'p', 'label', title);
        const drop = dropdown(title, choices, draft[key]);
        drop.dataset.key = `rule ${key}`;
        drop.onchange = () => { draft[key] = drop.value; mine.wrong = ''; drawMaker(); find(`rule ${key}`)?.focus({ preventScroll: true }); };
        form.append(drop);
      };
      const write = (title, key, maxLength, placeholder, hint, tag = 'input') => {
        into(form, 'label', '', title, { htmlFor: `rule-${key}` });
        const field = into(form, tag, '', '', { id: `rule-${key}`, maxLength, placeholder, autocomplete: 'off', value: draft[key], oninput: () => { draft[key] = field.value; tell(); } });
        field.dataset.key = `rule ${key}`;
        if (hint) { into(form, 'p', 'hint', hint, { id: `rule-${key}-hint` }); field.setAttribute('aria-describedby', `rule-${key}-hint`); }
      };
      pick('When', 'when', [['mention', 'Somebody writes to it in a channel'], ...(slack || draft.when === 'slack' ? [['slack', 'Anything is written in a Slack channel it’s in', 'To it or not']] : []), ...(discord || draft.when === 'discord' ? [['discord', 'Anything is written in a Discord channel it’s in', 'To it or not']] : [])]);
      pick('Written by', 'who', [['anyone', 'Anyone'], ['others', 'Anyone but you']]);
      pick('Which messages', 'which', [['words', 'With certain words'], ['about', 'About something', 'Claude judges, with your Claude plan'], ['both', 'With certain words, and about something', 'Claude judges the second part, with your Claude plan'], ['all', 'Every one']]);
      if (['words', 'both'].includes(draft.which)) write('It has one of these words', 'words', 320, 'refund, invoice', 'Up to 5, with commas between them. Capitals don’t matter.');
      if (['about', 'both'].includes(draft.which)) write('It’s about', 'about', 200, 'someone who’s unhappy with a delivery');
      pick('Then', 'do', [['message', 'Message you what they wrote'], ['remind', 'Remind you later'], ['reply', 'Reply there with a set text', 'The same one each time'], ...((state.rulesPass && others().length) || draft.do === 'pass' ? [['pass', 'Pass it to another bot', 'It answers you, with your Claude plan']] : [])]);
      if (draft.do === 'remind') pick('How much later', 'later', [['hour', 'An hour later'], ['tomorrow', 'The next day'], ['monday', 'The next Monday']]);
      if (draft.do === 'reply') write('The reply', 'reply', 500, 'Thanks! We’ll look at this today.', '', 'textarea');
      if (draft.do === 'pass') {
        pick('Which bot', 'pass', [...others().map((x) => [x.id, x.displayName || x.name]), ...(draft.pass && others().some((x) => x.id === draft.pass) ? [] : [[draft.pass, 'One that’s gone']])]);
        write('What it should do with it, if you want to say', 'job', 300, 'Say in one line what they need');
      }
      if (wrong) into(form, 'p', 'job', wrong, { role: 'alert' });
      const row = into(form, 'div', 'row', '');
      into(row, 'button', 'small', mine.old ? 'Save the change' : 'Start the rule', { type: 'submit' }).dataset.key = 'rule start';
      into(row, 'button', 'quiet small', 'Cancel', { type: 'button', onclick: shut }).dataset.key = 'rule cancel';
      form.onsubmit = (e) => { e.preventDefault(); return start(); };
      tell();
    }
    if (held) (find(held) ?? $('sheet-title')).focus({ preventScroll: true });
  }
  return (status) => {
    drawMaker();
    const its = comingShown && wakes ? wakes.filter((t) => t.kind === 'rule' && t.botId === b.id) : null;
    const on = its?.filter((t) => t.enabled).length;
    status.textContent = !its ? 'When this happens, do that' : !its.length ? 'None yet' : [on && `${on} on`, on < its.length && `${its.length - on} off`].filter(Boolean).join(', ');
    const rows = its?.map((t) => ({ t, title: ruleText(t.spec), facts: ruleFacts(b, t) }));
    const can = state && Object.values(hears()).some(Boolean); // the form is for what it can hear
    const now = JSON.stringify([comingShown, rows, !!state?.chat, can]);
    if (list.dataset.drawn === now) return; // keeps the place of someone who is tabbing
    const held = list.contains(document.activeElement) ? document.activeElement.dataset.key : null;
    list.dataset.drawn = now;
    list.replaceChildren();
    if (!comingShown) { if (held) $('sheet-title').focus({ preventScroll: true }); return; } // out of sight, or not known yet whose they are
    if (!its) { into(list, 'p', 'job', 'We couldn’t look up its rules.'); into(list, 'button', 'quiet small', 'Try again', { type: 'button', onclick: () => refresh() }).dataset.key = 'again'; return; }
    if (!its.length) into(list, 'p', 'job', `None yet. Add one here, or ${state.chat ? 'say one in the chat' : 'send it one in a direct message'}, like “message me when someone mentions you with the word refund”. You see what it will do before you allow it.`);
    for (const { t, title, facts } of rows) {
      const el = into(list, 'div', 'set rule', '');
      const words = into(el, 'div', 'words', '');
      const turns = into(el, 'div', 'turns', '');
      into(words, 'p', 'name', title);
      for (const text of facts) into(words, 'p', 'status', text);
      const pick = dropdown(`This rule: ${title}`, [['on', 'On'], ['off', 'Off']], t.enabled ? 'on' : 'off');
      pick.dataset.key = `on ${t.id}`;
      pick.onchange = () => turn(t, pick.value === 'on');
      turns.append(pick);
      if (can) {
        into(turns, 'button', 'quiet small', 'Change', { type: 'button', ariaLabel: `Change this rule: ${title}`, onclick: () => {
          const draft = drafted(t.spec);
          Object.assign(mine, { draft, old: { id: t.id, enabled: t.enabled, body: sent(draft) }, wrong: '' });
          drawMaker();
          find('rule when')?.focus();
        } }).dataset.key = `change ${t.id}`;
      }
      into(turns, 'button', 'quiet small', 'Delete', { type: 'button', ariaLabel: `Delete this rule: ${title}`, onclick: () => remove(t) }).dataset.key = `delete ${t.id}`;
    }
    if (held) (find(held) ?? $('sheet-title')).focus({ preventScroll: true });
    toFresh();
  };
}
/** What the bots do by themselves next. The words were typed in a chat, so they are only ever set as text. */
function renderComing() {
  const { bots } = state;
  const all = (comingShown && wakes || []).filter((t) => t.enabled && t.nextRunAt && (t.kind !== 'event' || state.events) && bots.some((b) => b.ready && b.id === t.botId));
  const next = [...all.filter((t) => !looksFor(t)).sort((a, b) => new Date(a.nextRunAt) - new Date(b.nextRunAt)), ...all.filter(looksFor)].slice(0, 4);
  show('coming', next.length > 0 && !state.paused);
  const lines = next.map((t) => {
    const i = bots.findIndex((b) => b.id === t.botId);
    const name = bots[i].displayName || bots[i].name;
    const watch = t.kind === 'watch' && `Watches ${new URL(t.spec.url).hostname}${forWords(t.spec)}`;
    const event = t.kind === 'event' && eventText(t.spec);
    return { i, title: t.spec.prompt || watch || event || 'Something you asked for', text: `${name}, ${event ? (t.spec.prompt ? `${event[0].toLowerCase()}${event.slice(1)}` : 'looked for every 5 minutes') : watch ? `every ${t.spec.intervalMinutes} minutes` : whenText(t.nextRunAt)}` };
  });
  const now = JSON.stringify([lines, bots]);
  if ($('coming-list').dataset.drawn === now) return; // keeps the place of someone who is tabbing
  $('coming-list').dataset.drawn = now;
  $('coming-list').replaceChildren(...lines.map(({ i, title, text }) => line(title, text, () => openPlans(bots[i]), smallFace(bots[i], i))));
}
function hideComing() {
  comingShown = false;
  show('coming', false);
  $('coming-list').replaceChildren();
  delete $('coming-list').dataset.drawn;
  $('plans-list').replaceChildren();
  delete $('plans-list').dataset.drawn;
  links.hide();
  tellRules();
  if (asking?.typed) asking(false);
  for (const p of [$('plans-wakes'), $('settings-wakes'), ...$('bots').querySelectorAll('.wakes'), ...[...$('rail-bots').children].map((button) => button.children[1].children[1])]) p.textContent = '';
}

/** What a bot is set to do without being asked: its schedules, tasks and watches, each with a way to cancel it. The words in them were typed in a chat, so they are only ever set as text. */
function renderPlans() {
  const index = state.bots.findIndex((x) => x.name === setting);
  const b = state.bots[index];
  const name = b.displayName || b.name;
  const colour = colourOf(b, index);
  $('plans-name').textContent = name;
  $('plans-title').textContent = `What ${name} does by itself`;
  $('plans-wakes').textContent = wakeText(b.id);
  draw('plans-figure', character(b, index));
  const at = (time) => new Date(time).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  const on = (t) => t.enabled && t.nextRunAt && !looksFor(t);
  const rules = comingShown && wakes?.filter((t) => t.botId === b.id && t.kind === 'rule').length || 0; // those are on its page About
  const list = comingShown && wakes?.filter((t) => t.botId === b.id && t.kind !== 'rule' && (t.kind !== 'task' || t.enabled || t.nextRunAt)) // a task that has run is over
    .sort((x, y) => (on(x) && on(y) ? new Date(x.nextRunAt) - new Date(y.nextRunAt) : on(y) - on(x))) // what comes first, then watches and what is paused
    .map(({ id, kind, spec, enabled, nextRunAt, lookedAt, failedLooks, missedAt }) => ({ id, kind, prompt: spec.prompt, paused: !enabled,
      missed: missedAt ? `Couldn’t send you one, or held it back, on ${at(missedAt)}` : '',
      what: kind === 'schedule' ? `Repeats: ${spec.when}` : kind === 'task' ? `Once: ${at(spec.due)}` : kind === 'hook' ? 'When something arrives at its private link' : kind === 'event' ? eventText(spec) : `Watches ${spec.page ?? spec.url}${forWords(spec)}, every ${spec.intervalMinutes} minutes`,
      next: enabled && kind === 'schedule' && nextRunAt ? `Next: ${whenText(nextRunAt)}` : '',
      // So that a watch with nothing to tell can be told from one that sees nothing.
      looks: !looksFor({ kind }) || !enabled || (kind === 'event' && !state.events) ? '' : kind === 'event' ? (failedLooks ? `Can’t look right now. ${lookedAt ? `Last looked ${at(lookedAt)}` : 'It hasn’t worked yet'}` : lookedAt ? `Last looked ${at(lookedAt)}, looks every 5 minutes` : 'Looks every 5 minutes') : failedLooks ? `Can’t read the page right now. ${lookedAt ? `Last read ${at(lookedAt)}` : 'It hasn’t been read yet'}` : lookedAt ? `Last looked ${at(lookedAt)}` : '',
      fixed: looksFor({ kind }) && spec.do === 'message' ? 'archie tells you itself, without using your Claude plan' : '',
      where: spec.to ? `Arrives in the ${spec.to.surface === 'slack' ? 'Slack' : 'Discord'} channel where you asked for it` : 'Arrives in your direct messages' }));
  if (comingShown) links.render(b.id, !!state.links); else links.hide();
  const now = JSON.stringify([b.id, name, comingShown, list, plan, !!state.chat, !!state.links, !!state.events, !!state.paused, rules]);
  const box = $('plans-list');
  if (box.dataset.drawn === now) return colour; // keeps the place of someone who is tabbing
  const held = box.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  box.dataset.drawn = now;
  box.replaceChildren();
  const add = (to, tag, className, textContent, more = {}) => to.appendChild(Object.assign(document.createElement(tag), { className, textContent, ...more }));
  if (!comingShown) return colour; // out of sight, or not known yet whose they are
  if (!list) {
    add(box, 'p', '', 'We couldn’t look up its plans.');
    add(box, 'button', 'quiet small', 'Try again', { onclick: () => refresh() });
    return colour;
  }
  if (!list.length) add(box, 'p', '', `Nothing yet. ${state.chat ? 'Say “every Friday, plan next week’s dinners” in the chat' : 'Send it “every Friday, plan next week’s dinners” in Slack or Discord'} and it shows up here.`);
  else {
    const rows = add(box, 'ul', 'lines', '');
    for (const t of list) {
      const li = add(rows, 'li', '', '');
      const words = add(li, 'div', t.prompt ? 'plan' : 'plan whole', '');
      add(words, 'p', 'name', t.prompt || t.what);
      const facts = [t.prompt && t.what, (t.kind === 'hook' && !state.links) || (t.kind === 'event' && !state.events) ? 'Switched off here for now' : t.paused ? 'Paused' : state.paused ? 'Paused with all your bots' : t.next, t.looks, t.fixed, t.missed, t.where].filter(Boolean);
      for (const text of facts) add(words, 'p', 'status', text);
      const button = (to, className, textContent, key, onclick) => {
        const made = add(to, 'button', className, textContent, { onclick });
        made.dataset.key = key;
        return made;
      };
      if (plan.renew === t.id) {
        const swap = add(li, 'div', 'sure', '');
        add(swap, 'p', '', 'Get a new link? The old one stops working at once.', { tabIndex: -1 }).dataset.key = `ask ${t.id}`;
        button(swap, 'small', 'Yes, new link', `yes ${t.id}`, () => { plan = {}; render(); links.renew(t.id); });
        button(swap, 'quiet small', 'Keep the old one', `keep ${t.id}`, () => { plan = {}; render(); find(`new ${t.id}`)?.focus({ preventScroll: true }); });
        continue;
      }
      if (plan.sure !== t.id) {
        if (t.kind === 'hook' && state.links) {
          button(li, 'quiet small', t.paused ? 'Turn on' : 'Pause', `pause ${t.id}`, () => links[t.paused ? 'resume' : 'pause'](t.id)).ariaLabel = `${t.paused ? 'Turn on' : 'Pause'} this: ${t.prompt}`;
          button(li, 'quiet small', 'New link', `new ${t.id}`, () => { plan = { renew: t.id }; render(); find(`ask ${t.id}`)?.focus({ preventScroll: true }); }).ariaLabel = `Get a new link for this: ${t.prompt}`;
        }
        button(li, 'quiet small', 'Cancel', `cancel ${t.id}`, () => { plan = { sure: t.id }; render(); find(`keep ${t.id}`)?.scrollIntoView({ block: 'nearest' }); find(`ask ${t.id}`)?.focus({ preventScroll: true }); }).ariaLabel = `Cancel this: ${t.prompt ? `${t.prompt}, ` : ''}${t.what}`;
        continue;
      }
      const sure = add(li, 'div', 'sure', '');
      add(sure, 'p', '', 'Cancel it for good?', { tabIndex: -1 }).dataset.key = `ask ${t.id}`; // takes the focus, not its button: a key held down would answer it
      button(sure, 'small', 'Yes, cancel it', `yes ${t.id}`, () => cancelPlan(t));
      button(sure, 'quiet small', 'Keep it', `keep ${t.id}`, () => { plan = {}; render(); find(`cancel ${t.id}`)?.focus({ preventScroll: true }); });
      if (plan.failed) add(sure, 'p', '', plan.failed, { role: 'alert' }).dataset.key = 'failed';
    }
    add(box, 'p', 'after', 'If it is already working on one of these, cancelling doesn’t stop that.');
  }
  if (rules) add(box, 'button', 'quiet small', rules === 1 ? 'See its rule' : `See its ${rules} rules`, { onclick: () => openSettings(b, 'rules') }).dataset.key = 'rules';
  function find(key) { return [...box.querySelectorAll('[data-key]')].find((el) => el.dataset.key === key); }
  if (plan.failed) find('failed')?.scrollIntoView({ block: 'nearest' });
  if (held) (find(held) ?? $('plans-title')).focus({ preventScroll: true });
  return colour;
}
/** One that is gone already, cancelled in a chat say, is as good as cancelled. What goes wrong is said next to it. */
const cancelPlan = async (t) => {
  await act(() => cancelling(t));
  const lost = [document.body, $('plans-title')].includes(document.activeElement); // where `act` leaves it, unless the person went elsewhere
  if (lost && plan.sure === t.id && plan.failed) [...$('plans-list').querySelectorAll('[data-key]')].find((el) => el.dataset.key === `yes ${t.id}`)?.focus({ preventScroll: true }); // it was drawn afresh
};
const cancelling = async (t) => {
  const mine = session;
  let failed = null;
  try {
    const { ok, error } = await call('/api/triggers/delete', { id: t.id, kind: t.kind });
    if (!ok && error !== 'not_found') failed = PROBLEMS.failed;
  } catch (err) {
    if (err.code === 'signed_out') throw err;
    failed = PROBLEMS[err.code] ?? PROBLEMS.failed;
  }
  if (mine !== session) return;
  if (!failed) { wakes = wakes?.filter((w) => w.id !== t.id) ?? null; links.gone(t.id); }
  if (plan.sure === t.id) plan = failed ? { sure: t.id, failed } : {};
};

/** The page called Settings: the Claude account, the way to each bot's own apps, and leaving. */
const PHONE = {
  on: 'On: approvals and check-ins. Press to turn off.',
  off: 'Off. Press to hear about approvals and check-ins.',
  blocked: 'Blocked in your browser’s settings.',
  home_screen: 'Only from your home screen. Press to see how.',
  cannot: 'This browser can’t show them.',
};
function renderPhone() {
  show('phone-row', phoneIs !== 'none');
  $('phone-status').textContent = PHONE[phoneIs] ?? '';
}
/** The folder whose window is open: null for the form of a new one, undefined if there is none such. */
const folderOpen = () => (opened === 'folder:new' ? null : state.folders?.find((f) => opened === `folder:${f.id}`));
/** Shared folders: a row for each, and the window of the one that is open. Their files are not shown here. */
function renderFolders() {
  const { folders = [], bots, machine } = state;
  const ready = bots.filter((b) => b.ready);
  show('account-folders', folders.length > 0 || (ready.length > 1 && machine === 'ready'));
  const names = (f) => all(f.bots.map((id) => ready.find((b) => b.id === id)).filter(Boolean).map((b) => b.displayName || b.name));
  const rows = folders.map((f) => [`folder:${f.id}`, f.name, f.deleting ? 'Its files aren’t deleted yet' : names(f) || 'No bot can use it']);
  if (folders.filter((f) => !f.deleting).length < 5) rows.push(['folder:new', 'New shared folder', 'You pick the bots that may use it']);
  const list = $('folder-list');
  if (list.dataset.drawn !== JSON.stringify(rows)) {
    list.dataset.drawn = JSON.stringify(rows);
    list.replaceChildren(...rows.map(([key, title, text]) => {
      const row = line(title, text, () => openWindow(key));
      row.children[0].ariaHasPopup = 'dialog';
      row.dataset.key = key;
      return row;
    }));
  }
  if (!opened?.startsWith('folder:')) return dropFolder();
  if (folderOpen() === undefined) { // deleted, here or on another page
    if (!working) { opened = null; placed = null; }
    return;
  }
  const f = folderOpen();
  $('sheet-title').textContent = f ? f.name : 'New shared folder';
  const to = $('account-folder');
  const drawn = JSON.stringify([opened, f?.deleting, ready.map((b) => [b.id, b.name, b.displayName, b.avatarId])]);
  if (to.dataset.drawn !== drawn) { // keeps what somebody is typing, and a question that is open
    to.dataset.drawn = drawn;
    to.replaceChildren();
    if (f?.deleting) folderLeft(to, f); else if (f) folderPage(to, f, ready); else folderForm(to, ready);
  }
  if (f) for (const i of to.querySelectorAll('input')) i.checked = f.bots.includes(i.value);
}
/** Its window starts afresh when it is next shown. */
function dropFolder() {
  $('account-folder').replaceChildren();
  delete $('account-folder').dataset.drawn;
}
const into = (to, tag, className, textContent, o = {}) => to.appendChild(Object.assign(document.createElement(tag), { className, textContent, ...o }));
/** A tick for each bot that is ready. onset: called when one is changed. */
function folderBots(to, ready, onset) {
  const set = into(to, 'fieldset', '', '');
  into(set, 'legend', '', 'Bots that may use it');
  const pick = into(set, 'div', 'pick', '');
  return ready.map((b) => {
    const label = into(pick, 'label', '', '');
    const tick = into(label, 'input', '', '', { type: 'checkbox', value: b.id, onchange: (e) => onset?.(b, e.target.checked, tick) });
    label.append(smallFace(b, state.bots.indexOf(b)), b.displayName || b.name);
    return tick;
  });
}
const FOLDER_RULES = [
  'A bot you tick can read, add, change and delete everything in the folder, and sees what the others change while it works.',
  'What one bot saves there, the others read. If a bot took in something misleading from outside, it can reach the others that way. They are told to treat it as information, not as orders.',
  'In a channel where others read along, no bot can open it.',
];
function folderPage(to, f, ready) {
  const box = panel(to, 'Who works in it', undefined, `Your bots find it as shared/${f.name} among their own files. A bot that’s working now gets a change the next time it starts.`);
  folderBots(box, ready, async (b, on, tick) => {
    const who = b.displayName || b.name;
    if (on) {
      const still = samePersonStill();
      const yes = await sure({ title: `Let ${who} use ${f.name}?`, texts: FOLDER_RULES, yes: 'Let it' });
      if (!still()) return;
      if (!yes || opened !== `folder:${f.id}` || !folderOpen() || folderOpen().deleting) { tick.checked = false; if (tick.isConnected) tick.focus({ preventScroll: true }); return; }
    }
    let done = false;
    await act(async () => { await call('/api/folders/bot', { id: f.id, bot: b.id, on }); done = true; });
    if (done && opened === `folder:${f.id}` && $('notice').hidden) notice(`Saved. ${who} ${on ? 'can use' : 'can’t use'} this folder${on ? '' : ' any more'}.`, true);
  });
  const more = fold(box, `folder ${f.id}`, 'What to know');
  for (const text of FOLDER_RULES) into(more, 'p', 'job', text);
  const end = panel(to, 'Delete it', undefined, 'The folder and every file in it, for all your bots.');
  const first = into(end, 'button', 'quiet small', 'Delete this folder', { onclick: () => {
    first.remove();
    const sure = into(end, 'div', '', '', { tabIndex: -1 });
    into(sure, 'p', 'job', `Delete ${f.name} and everything in it? You can’t undo this. Bots that are working finish first.`);
    const row = into(sure, 'div', 'row', '');
    into(row, 'button', 'small', 'Yes, delete it', { onclick: () => deleteFolder(f) });
    into(row, 'button', 'quiet small', 'Keep it', { onclick: () => { delete to.dataset.drawn; renderFolders(); to.querySelector('button')?.focus(); } });
    sure.focus({ preventScroll: true }); // the question, not its button: a key held down would answer it
  } });
}
function folderLeft(to, f) {
  const box = panel(to, 'Not deleted yet', undefined, 'No bot can open it any more, but its files may still be on your bots’ machine.');
  into(box, 'button', 'small', 'Delete them now', { onclick: () => deleteFolder(f) });
}
const deleteFolder = (f) => act(() => call('/api/folders/delete', { id: f.id }), 'Deleting it. If a bot is working, this waits for it.');
function folderForm(to, ready) {
  const form = into(to, 'form', '', '');
  into(form, 'label', '', 'Name', { htmlFor: 'folder-name' });
  const name = into(form, 'input', '', '', { id: 'folder-name', maxLength: 30, pattern: '[a-z0-9][a-z0-9\\-]*', autocomplete: 'off', autocapitalize: 'none', spellcheck: false, required: true });
  name.setAttribute('aria-describedby', 'folder-hint');
  into(form, 'p', 'hint', 'Lowercase letters, numbers and dashes, like launch-plans.', { id: 'folder-hint' });
  const ticks = folderBots(form, ready);
  const rules = into(form, 'ul', 'rules', '');
  for (const text of FOLDER_RULES) into(rules, 'li', '', text);
  into(into(form, 'div', 'row', ''), 'button', '', 'Make the folder');
  form.onsubmit = (e) => {
    e.preventDefault();
    const called = name.value.trim();
    return savedBy(async () => {
      await call('/api/folders', { name: called, bots: ticks.filter((t) => t.checked).map((t) => t.value) });
      opened = placed = null;
    }, `${called} is made.`, null, state.folders?.length ? 'Making it.' : 'Making it. The first one takes about a minute, because your bots’ machine starts again. If a bot is working, this waits for it.');
  };
}
const timeOf = (minute) => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
/** The morning digest: its row in Settings, and its window. What somebody is choosing there stays until what is saved changes. */
function renderDigest() {
  const { digest: d, bots, chats } = state;
  const ready = bots.filter((b) => b.ready);
  const from = d?.bots.length === 1 ? '1 bot' : `${d?.bots.length} bots`;
  show('digest-row', ready.length > 0);
  $('digest-status').textContent = !d?.on ? 'Off. One message with what your bots found, instead of one from each' : !d.bots.length ? 'On, but no bot is in it' : `${d.weekdays ? 'Weekdays' : 'Every day'} at ${timeOf(d.minute)}, from ${from}`;
  const to = $('account-digest');
  if (opened !== 'digest') { to.replaceChildren(); delete to.dataset.drawn; return; }
  if (!ready.length) { if (!working) { opened = null; placed = null; } return; }
  const drawn = JSON.stringify([d, chats.map((c) => c.surface), ready.map((b) => [b.id, b.name, b.displayName, b.avatarId])]);
  if (to.dataset.drawn === drawn) return;
  to.dataset.drawn = drawn;
  to.replaceChildren();
  const add = (into, tag, className, textContent = '', o = {}) => into.appendChild(Object.assign(document.createElement(tag), { className, textContent, ...o }));
  const box = panel(to, 'One message in the morning', !!d?.on, 'What your bots’ schedules and page watches find from midnight on waits, and comes as one direct message from archie, with a part for each bot. After that, everything comes by itself again.');
  const form = add(box, 'form', '');
  const field = (title, el) => { const label = add(form, 'label', 'level', title); label.append(el); return el; };
  const choice = (title, value, choices) => {
    return field(title, dropdown(title, choices, value));
  };
  const time = field('Send it at', Object.assign(document.createElement('input'), { type: 'time', required: true, min: '00:01', value: timeOf(d?.minute ?? 510) }));
  add(form, 'p', 'hint', `Time in ${d?.zone ?? zoneHere()}.`);
  const days = choice('On', d?.weekdays ? 'weekdays' : 'all', [['all', 'Every day'], ['weekdays', 'Monday to Friday']]);
  const services = [...new Set(chats.map((c) => c.surface))].filter((s) => CHATS[s]);
  const where = services.includes(d?.surface) ? d.surface : services[0];
  const service = services.length > 1 ? choice('In', where, services.map((s) => [s, CHATS[s].title])) : { value: where };
  const set = add(form, 'fieldset', '');
  add(set, 'legend', '', 'Bots in it');
  const pick = add(set, 'div', 'pick');
  const ticks = ready.map((b) => {
    const label = add(pick, 'label', '');
    const tick = add(label, 'input', '', '', { type: 'checkbox', value: b.id, checked: d ? d.bots.includes(b.id) : true });
    label.append(smallFace(b, bots.indexOf(b)), b.displayName || b.name);
    return tick;
  });
  const save = (body) => savedBy(async () => { await call('/api/digest', { ...body, zone: zoneHere() }); opened = placed = null; }, body.on ? 'Saved.' : 'The morning digest is off.');
  const row = add(form, 'div', 'row');
  add(row, 'button', '', d?.on ? 'Save' : 'Turn it on');
  if (d?.on) add(row, 'button', 'quiet', 'Turn it off', { type: 'button', onclick: () => save({ on: false, minute: d.minute, weekdays: d.weekdays, surface: where, bots: d.bots }) });
  form.onsubmit = (e) => {
    e.preventDefault();
    const [hour, minute] = time.value.split(':').map(Number);
    return save({ on: true, minute: hour * 60 + minute, weekdays: days.value === 'weekdays', surface: service.value, bots: ticks.filter((t) => t.checked).map((t) => t.value) });
  };
  const more = fold(box, 'digest', 'What to know');
  for (const text of ['Reminders, tasks for an exact time, approval cards, check-ins and answers to you never wait. Neither does anything that goes to a channel.',
    'A schedule for later than the digest comes by itself, so set the ones you want in it earlier. If a bot is still working when it is time, the digest waits for it for up to 15 minutes.',
    'If there is nothing to tell you, nothing is sent. It takes nothing extra from your Claude plan: these are your bots’ own words.',
    'To answer something in it, write to that bot itself. A new bot isn’t in the digest until you tick it here.']) add(more, 'p', 'job', text);
}
let finding = null; // the question to the browser where they are, while it is open
const WHERE_MS = 10 * 60_000;
let lookedWhere = 0; // when the page last looked by itself where they are
/** They shared it once: from then on the page brings it up to date while it is in sight. Only in a browser that allows it already, so nobody is asked again, and only to where it is sure to about a kilometre. */
async function whereAgain() {
  if (!state?.whereStays || document.hidden || finding || Date.now() - lookedWhere < WHERE_MS) return;
  lookedWhere = Date.now();
  const still = samePersonStill();
  const allowed = await navigator.permissions?.query({ name: 'geolocation' }).catch(() => null);
  if (allowed?.state !== 'granted' || !still()) return;
  const found = await whereNow();
  if (found.problem || found.about > 1000 || !still() || !state?.whereStays || finding) return;
  const { since } = await call('/api/where/again', { lat: found.lat, lon: found.lon }).catch(() => ({}));
  if (!since || !still() || !state?.whereStays) return;
  state.whereSince = since;
  renderWhere();
}
/** Where the person is, asked of their browser: { lat, lon, about }, about in metres. The browser asks them first, for as long as they take. */
const whereNow = () => new Promise((done) => {
  if (!navigator.geolocation) return done({ problem: 'where_unknown' });
  navigator.geolocation.getCurrentPosition(({ coords: c }) => done({ lat: c.latitude, lon: c.longitude, about: c.accuracy }),
    (e) => done({ problem: e.code === 1 ? 'where_refused' : 'where_unknown' }), { timeout: 20_000, maximumAge: 60_000 });
});
/** Where they are, for the look-up "Near me": its row in Settings, and its window. A press on its button shares it, only while the window stays open; after that whereAgain keeps it up to date. */
function renderWhere() {
  const since = state.whereSince;
  const here = !!since || !!(tools?.open && tools.everyday.some((e) => e.name === 'nearby'));
  const at = since && new Date(since).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  show('where-row', here);
  $('where-status').textContent = since ? `Shared, last updated ${at}` : 'Not shared. For places near you, and the weather there';
  const to = $('account-where');
  if (opened !== 'where') { to.replaceChildren(); delete to.dataset.drawn; return; }
  if (!here) { if (tools && !working) { opened = placed = finding = null; } return; }
  const drawn = JSON.stringify([since, state.whereStays]);
  if (to.dataset.drawn === drawn) return;
  to.dataset.drawn = drawn;
  to.replaceChildren();
  const add = (into, tag, className, textContent = '', o = {}) => into.appendChild(Object.assign(document.createElement(tag), { className, textContent, ...o }));
  const box = panel(to, 'For Near me', undefined, 'With it a bot can find a pharmacy or a café close by, say how far away something is, and look up the weather in your town.');
  add(box, 'p', 'hint', since && !state.whereStays ? `Shared ${at}. archie forgets this one 24 hours after you shared it. Share it again and it stays up to date by itself.`
    : `${since ? `Last updated ${at}. archie` : 'You share it once, and your browser asks you first. After that archie'} looks again by itself whenever this page is open in a browser that allows it. It keeps only the latest place, to about 100 m, until you delete it.`);
  const row = add(box, 'div', 'row');
  const words = since ? 'Share it again' : 'Share where you are';
  const share = add(row, 'button', '', words, { type: 'button' });
  share.onclick = async () => {
    if (finding || working) return;
    const still = samePersonStill();
    const mine = finding = {};
    afresh();
    share.textContent = 'Asking your browser…';
    const found = await whereNow();
    if (!still() || finding !== mine || closing || shown !== 'account' || opened !== 'where') return; // they left the window, or signed out: then nothing is shared
    finding = null;
    share.textContent = words;
    const rough = found.about > 1000 ? ` Your browser knows it only to about ${Math.round(found.about / 1000)} km.` : '';
    await savedBy(async () => {
      lookedWhere = Date.now(); // this was the look
      if (found.problem) throw Object.assign(new Error(), { code: found.problem });
      await call('/api/where', { lat: found.lat, lon: found.lon });
      opened = placed = null;
    }, `Shared.${rough}`);
  };
  if (since) add(row, 'button', 'quiet', 'Delete it', { type: 'button', onclick: () => savedBy(async () => { await call('/api/where/forget', {}); opened = placed = null; }, 'Deleted. archie doesn’t know where you are any more.') });
  const more = fold(box, 'where', 'What to know');
  for (const text of ['The page looks about every 10 minutes while it is in sight. When it is closed, archie doesn’t know where you go: the bot then says how old the place is.',
    'If your browser asks every time, or you use another one, archie can’t look by itself there. Allow location for this page in that browser’s settings, or press Share it again.',
    'A bot uses it only after you add Near me to it, under Tools in its settings. Then only when you ask it yourself or in a schedule of yours, and only where you alone read the answer.',
    'For a look-up the place goes, to about 100 m, to Photon, a map search by komoot, or to Wikipedia for sights. The bot gets names and distances, not the spot itself.',
    'A bot that can know your mail can’t look up the way to a place by its name. The rest works.',
    'Deleting it doesn’t take back what a bot already said or noted, such as the name of your town.']) add(more, 'p', 'job', text);
}
/** Suggestions: their row in Settings, and their window. Off until they are turned on here or with /archie suggestions. */
function renderSuggest() {
  const on = state.suggests === true;
  const here = on || state.bots.some((b) => b.ready);
  show('suggest-row', here);
  $('suggest-status').textContent = on ? 'On. Now and then a bot suggests one thing' : 'Off. Ideas for a schedule, a tool or a setting, now and then';
  const to = $('account-suggest');
  if (opened !== 'suggest') { to.replaceChildren(); delete to.dataset.drawn; return; }
  if (!here) { if (!working) opened = placed = null; return; }
  if (to.dataset.drawn === String(on)) return;
  to.dataset.drawn = String(on);
  to.replaceChildren();
  const box = panel(to, 'One idea now and then', on, 'A bot looks at what you wrote to it lately and may suggest one thing: a schedule, a rule for a word in a channel, a tool to connect or a setting.');
  into(box, 'p', 'hint', 'It comes as a private card, in your direct messages in Slack or Discord or on this page, with Yes, Not now and Stop suggesting. Nothing is added without your Yes.');
  into(box, 'p', 'hint', 'Looking takes one short request from your Claude plan, at most once a day, and only after you wrote to one bot at least 5 times since the last look.');
  const set = (now) => savedBy(async () => { await call('/api/suggestions', { on: now, zone: zoneHere() }); opened = placed = null; }, now ? 'Suggestions are on.' : 'Suggestions are off.');
  into(into(box, 'div', 'row', ''), 'button', on ? 'quiet' : '', on ? 'Turn them off' : 'Turn them on', { type: 'button', onclick: () => set(!on) });
  const more = fold(box, 'suggest', 'What to know');
  for (const text of ['There are at least 3 days between two suggestions, and 14 after three in a row you didn’t take up. archie looks only between 9:00 and 21:00, and a card waits for you for up to a day.',
    'A bot looks only at what you wrote to it yourself in the last 14 days, in direct messages and on this page. archie doesn’t open channels, mail or files for this. Text you pasted into a message yourself is part of it, also when somebody else wrote it.',
    'What you told one bot isn’t shown to another. Write to a bot in a direct message or on this page first: until then archie has nowhere to send a suggestion.',
    'Yes to a schedule or a rule sets it for that bot, and the card says what it costs. For a tool or a setting, Yes only shows you where to turn it on.',
    'It can suggest a schedule only once archie knows your time zone. Tell a bot once, like “my time zone is Europe/Lisbon”.']) into(more, 'p', 'job', text);
}
function renderAccount() {
  renderPhone();
  const { claude, bots } = state;
  if ($('claude-do').parentElement !== $('account-claude')) $('account-claude').append($('claude-do'));
  renderClaude();
  if (opened === 'claude') $('sheet-title').textContent = $('claude-title').textContent;
  $('claude-status').textContent = !claude.signedIn ? 'Not signed in' : claude.auth === 'api_key' ? 'Your API key' : 'Your Claude plan';
  renderFolders();
  $('accounts-status').textContent = all(state.chats.map((c) => CHATS[c.surface]?.title ?? c.surface));
  renderDigest();
  renderWhere();
  renderSuggest();
  const ready = bots.filter((b) => b.ready);
  if (!$('claude-use').children.length) planUseBox($('claude-use'));
  show('account-apps', ready.length > 0);
  const drawn = JSON.stringify(bots);
  if ($('account-bots').dataset.drawn === drawn) return 'paper'; // keeps the place of someone who is tabbing
  $('account-bots').dataset.drawn = drawn;
  $('account-bots').replaceChildren(...ready.map((b) => {
    const own = [['discord', 'Discord', b.discordApp], ['slack', 'Slack', b.slackApp]].filter(([, , a]) => a);
    const wrong = own.find(([, , a]) => a.status !== 'ok') ?? own.find(([, , a]) => a.public);
    const text = own.map(([, service, a]) => `${service}: ${a.status !== 'ok' ? 'needs a new token' : a.public ? 'its app is public' : 'its own app'}`).join('. ');
    return line(b.displayName || b.name, text || 'On the shared archie', () => openSettings(b, wrong?.[0] ?? null), smallFace(b, bots.indexOf(b)));
  }));
  return 'paper';
}

/** A bot as a file for its owner. Its notes are only on its machine, so making one wakes that. */
function deleteBox(to, b) {
  const box = panel(to, 'What goes', undefined, 'Its memory, all its files, its picture and what you said with it here are deleted, and its schedules and watches stop. Messages in your chats stay there. archie’s own copy of what was said there goes after 30 days, and its name, job and a list of what it did stay in archie’s records.');
  box.append(Object.assign(document.createElement('button'), { type: 'button', className: 'small', textContent: `Delete ${b.displayName || b.name}…`, onclick: () => deleteBot(b) }));
}
/** Deletes a bot, once they said yes. The page goes back to the others, and there is room for a new one. */
async function deleteBot(b) {
  const name = b.displayName || b.name;
  const still = samePersonStill();
  if (!await sure({ title: `Delete ${name}?`, yes: 'Delete it', texts: [`This deletes ${name} with its memory and all its files. That can’t be undone.`] }) || !still()) return;
  let gone = false;
  saved();
  await act(async () => {
    await call('/api/bots/delete', { id: b.id });
    gone = true;
    want = setting = opened = placed = finishing = null;
  }, `Deleting ${name}…`);
  if (gone && still() && $('notice').hidden) saved(`${name} is deleted. Its files are being removed, and archie messages you when that’s done.`);
}
function fileBox(to, b) {
  const box = panel(to, 'What goes into the file', undefined, 'How it looks and talks, its job, all of its own notes, and its schedules and watches. To make a bot from it, here or on another archie, press Import from a file on the page for a new bot.');
  const make = (tag, more) => Object.assign(document.createElement(tag), more);
  const said = make('p', { className: 'job', role: 'status' });
  const save = make('button', { className: 'small', textContent: 'Save the file' });
  save.onclick = async () => {
    const mine = session;
    wait([save], true);
    said.textContent = 'Getting its notes… This can take a moment if its machine is asleep.';
    try {
      const { file, left } = await call('/api/bots/export', { id: b.id });
      if (mine !== session) return; // signed out meanwhile
      const url = URL.createObjectURL(new Blob([`${JSON.stringify(file, null, 2)}\n`], { type: 'application/json' }));
      make('a', { href: url, download: `${b.name}.archie.json` }).click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      said.textContent = ['Saved. Its notes can be private, so keep the file to yourself.', leftWords(left)].filter(Boolean).join(' ');
    } catch (err) {
      if (err.code !== 'signed_out') said.textContent = PROBLEMS[err.code] ?? PROBLEMS.failed;
    }
    wait([save], false);
  };
  box.append(make('p', { className: 'job', textContent: 'Not in it: its tools, whether it searches the web, your chats and conversations, its own Slack or Discord app, who may talk to it, one-time tasks, its work files, and a picture you uploaded.' }), save, said);
}

/** The page about one bot: what it does in a sentence, its choices in boxes, and rows that open the rest in a small window over the page. */
function renderSettings() {
  const { bots } = state;
  const i = bots.findIndex((b) => b.name === setting);
  const b = bots[i];
  const colour = colourOf(b, i);
  $('settings-title').textContent = b.displayName || b.name;
  $('settings-wakes').textContent = wakeText(b.id);
  draw('settings-figure', character(b, i));
  const now = JSON.stringify([b, state.machine]);
  tellTools();
  if ($('bot-parts').dataset.drawn === now) { choosePart(); return colour; } // keeps what somebody is typing or reading
  $('bot-parts').dataset.drawn = now;
  hideNotes();
  const held = $('part-list').contains(document.activeElement) ? document.activeElement.dataset.key : null;
  const writing = $('bot-parts').contains(document.activeElement) && document.activeElement.dataset.key?.startsWith('rule ') ? document.activeElement : null;
  const caret = writing?.selectionStart;
  const add = (to, tag, className, textContent = '', more = {}) => to.appendChild(Object.assign(document.createElement(tag), { className, textContent, ...more }));
  $('bot-parts').replaceChildren();
  $('part-list').replaceChildren();
  const drawn = []; // { key, title, button, page, folded }: page is what its window shows, if it has one
  const put = (button, more) => { button.dataset.key = more.key; drawn.push({ button, ...more }); return button; };
  const windowOf = (key, title, fill) => {
    const page = add($('bot-parts'), 'section', 'panels');
    fill(page);
    const open = () => {
      if (!$('settings-body').dataset.open) pressed = key; // not from inside another window
      part = key;
      $('settings-body').dataset.open = 'yes';
      choosePart(true);
      place('settings');
      page.opened?.(); // what it looks up each time it is opened
    };
    return { key, title, page, open };
  };
  const row = (to, key, title, status, fill, folded) => {
    const its = windowOf(key, title, fill);
    const li = line(title, status, its.open);
    put(li.children[0], { ...its, folded }).ariaHasPopup = 'dialog';
    to.append(li);
    return li.children[0].children[0].children[1]; // the line under its name
  };
  const sum = add($('part-list'), 'p', 'sum');
  const box = (title) => { const el = add($('part-list'), 'section', 'box'); if (title) add(el, 'h2', '', title); return el; };
  const set = (to, title, status, control) => {
    const el = add(to, 'div', 'set');
    const words = add(el, 'div', 'words');
    add(words, 'p', 'name', title);
    if (status) add(words, 'p', 'status', status);
    if (control) el.append(control);
    return words;
  };
  const choices = choicesOf(b);
  const choice = (to, c) => {
    const pick = dropdown(c.title, c.choices, c.now);
    pick.onchange = () => changeTo(b.id, c.key, pick.value);
    return set(to, c.title, c.note, put(pick, { key: c.key, title: c.title }));
  };
  const know = (to, its) => {
    const more = fold(to, `know ${to.children[0].textContent}`, 'What to know');
    for (const c of its) if (c.know) { add(more, 'h3', '', c.title); for (const text of c.know) add(more, 'p', 'job', text); }
  };

  row(add(box('Who it is'), 'ul', 'lines'), 'look', 'Look and personality', 'Name, picture and how it talks', (to) => editBot(to, b));

  const itsTools = box('Its tools');
  const people = box('Other people');
  for (const service of ['slack', 'discord']) {
    const a = b[`${service}App`];
    const its = choices.filter((c) => c.key.endsWith(`-${service}`));
    const openApp = () => drawn.find(({ key }) => key === service).open();
    if (!a) {
      const title = `On ${SERVICE[service]}, it answers`;
      set(people, title, 'Only you. To let others in, give it an app of its own.', put(Object.assign(document.createElement('button'), { type: 'button', className: 'quiet small', textContent: 'Set up', ariaLabel: `Set up its own ${SERVICE[service]} app`, onclick: openApp }), { key: `talk-${service}`, title }));
    }
    for (const c of its) {
      const words = choice(people, c);
      if (c !== its[0] || (a.status === 'ok' && !a.public)) continue;
      add(words, 'p', 'status', `${appStatus(a, false)}.`);
      add(words, 'button', 'quiet small', 'Fix it', { type: 'button', ariaLabel: `Fix its ${SERVICE[service]} app`, onclick: openApp });
    }
  }
  if (othersCanTalk(b)) {
    const tool = GUEST_TOOLS.findLast((t) => b.guestTools?.includes(t.name) && !(b.noWeb && t.name === 'web_search'))?.name;
    row(add(people, 'ul', 'lines'), 'tools', 'What others can use', [{ web_search: 'Web search', linear: 'Linear, when you allow it' }[tool], b.guestReminders && 'Reminders'].filter(Boolean).join(', ') || 'Nothing yet, only answers', (to) => { guestToolsBox(to, b); remindersBox(to, b); });
  }
  if (b.slackApp || b.discordApp) row(add(people, 'ul', 'lines'), 'places', 'Channels', 'Where it is now, and what it does in each', (to) => { to.opened = channelsBox(panel(to, 'Where it is now', undefined, 'The channels that you and its own app are both in. Silent means it reads nothing and says nothing there. The shared archie still works there.'), b); });
  choice(people, choices.find((c) => c.key === 'channels'));
  for (const c of choices) if (c.group === 'tools') choice(itsTools, c);
  know(people, choices.filter((c) => !c.group));

  const itself = box('By itself');
  const itsRules = add(itself, 'ul', 'lines');
  let itsBox;
  const ruleLine = row(itsRules, 'rules', 'Rules', '', (to) => { itsBox = rulesBox(panel(to, 'When this happens, do that', undefined, 'Only you can make or change them.'), b); });
  tellRules = () => itsBox(ruleLine);
  for (const c of choices) if (c.group === 'itself') choice(itself, c);
  know(itself, choices.filter((c) => c.group === 'itself'));

  const advanced = fold(box(), 'advanced', 'Advanced');
  const rest = add(advanced, 'ul', 'lines');
  row(rest, 'memory', 'What it remembers', 'Its notes and latest conversations', (to) => {
    const notes = panel(to, 'Its own notes', undefined, 'What this bot wrote down for itself. Looking at them wakes its machine.');
    botMemoryBox(notes, b, talkBox(panel(to, 'Your latest conversations', undefined, 'What it remembers of what you said to each other: up to 300 exchanges in your direct messages and 50 in each channel, for at most 30 days.'), b));
  }, advanced);
  row(rest, 'undo', 'Undo', 'Put its memory and files back', (to) => undoBox(panel(to, 'Go back to an earlier point', undefined, 'Before it works for you, archie keeps a copy of its memory and work files: the last 10 that differ, for up to 7 days. Looking at them wakes its machine.'), b), advanced);
  row(rest, 'asking', 'Without asking', 'Calls you told it not to ask about', (to) => withoutAskingBox(to, b), advanced);
  row(rest, 'may', 'Everything in one list', [othersCanTalk(b) ? 'Others can talk to it' : 'Others can’t talk to it', joinsIn(b) && 'it joins in'].filter(Boolean).join(', '), (to) => mayBox(to, b, (key) => {
    const its = drawn.find((p) => p.key === key);
    if (its.page) return its.open();
    pressed = key; // where the keyboard goes once the window is closed
    shut();
  }), advanced);
  row(rest, 'slack', 'Its own Slack app', appStatus(b.slackApp, !!b.slackApp?.permissions?.channels), (to) => slackApp(to, b), advanced);
  row(rest, 'discord', 'Its own Discord app', appStatus(b.discordApp), (to) => discordApp(to, b), advanced);
  row(rest, 'activity', 'Activity', 'How much it’s used, and why it was quiet', (to) => { useBox(panel(to, 'How much it’s used', undefined, 'How often it answered you and others lately. Only numbers, never what anybody wrote.'), b); quietBox(panel(to, 'When it’s quiet', undefined, 'What holds it back right now, and what it did in the last day.'), b); }, advanced);
  row(rest, 'file', 'Save as a file', 'To keep, or to make another bot from', (to) => fileBox(to, b), advanced);
  row(rest, 'share', 'Share as a template', 'A link to its job and personality', (to) => shareBox(to, b), advanced);
  row(rest, 'delete', 'Delete this bot', 'With its memory and files', (to) => deleteBox(to, b), advanced);

  /** Its tools, each with a way to take it away, and one list to add from. Drawn anew when what is known of them changes. */
  const fixed = [...itsTools.children];
  const tellIts = () => {
    const at = itsTools.contains(document.activeElement) ? document.activeElement.dataset.key : null;
    drawn.splice(0, Infinity, ...drawn.filter((p) => !p.tool));
    itsTools.replaceChildren(...fixed);
    const { open = false, failed = false, list = [] } = tools ?? {};
    itsTools.hidden = fixed.length === 1 && !!tools && !failed && !open && !list.length;
    const button = (key, title, label, onclick) => put(Object.assign(document.createElement('button'), { type: 'button', className: 'quiet small', textContent: label, ariaLabel: `${label}: ${title}`, onclick }), { key, title, tool: true });
    if (!tools) set(itsTools, 'Looking up its tools…');
    if (failed) set(itsTools, 'We couldn’t look up its tools just now.', '', button('tools-again', 'its tools', 'Try again', () => act(loadTools)));
    const its = list.filter((t) => t.state !== 'removing' && t.bots.includes(b.name));
    for (const t of its) {
      const wrong = SHORT[shownState(t)] ?? (!open ? 'Can’t be used now' : canAct(b, t) ? '' : `Can’t be used: its own ${nameOf(t)} app isn’t working`);
      const remove = button(`tool ${t.name}`, nameOf(t), 'Remove', () => takeTool(b.id, t.name));
      remove.dataset.tool = 'remove';
      const words = set(itsTools, nameOf(t), wrong || (t.everyday || t.acts ? [...tools.everyday, ...tools.acts].find((e) => e.url === t.url)?.about : ABOUT[t.name]) || t.url, remove);
      if (open && ['sign_in_again', 'failed', 'address'].includes(t.state)) add(words, 'button', 'quiet small', 'Fix it', { type: 'button', ariaLabel: `Fix it: ${nameOf(t)}`, onclick: () => { toPage('tools')(); openWindow(`tool:${t.name}`); } });
    }
    if (open) {
      const more = dropdown('Add a tool', toolChoices(b), '');
      more.dataset.tool = 'add';
      more.onchange = () => { const pick = more.value; more.value = ''; return giveTool(b.id, pick); };
      set(itsTools, its.length ? 'Add another' : 'Add a tool', its.length ? 'It asks you before it uses a tool you connected, unless you told it not to. Look-ups mostly don’t ask.' : 'One you connected, an everyday look-up, or a new one', put(more, { key: 'add-tool', title: 'Add a tool', tool: true }));
    }
    if (at) focusOn(drawn.some((p) => p.key === at) ? at : 'add-tool');
  };

  /** What it does now, in a sentence. An underlined part leads to where it is changed. */
  const tellSum = () => {
    // Not a <button>: a browser never breaks one over two lines like the words around it.
    const link = (text, then) => {
      const onclick = () => { if (!working) then(); };
      return Object.assign(document.createElement('span'), { role: 'button', tabIndex: 0, textContent: text, ariaLabel: `${text}. Change it`, onclick, onkeydown: (e) => { if (!e.repeat && ['Enter', ' '].includes(e.key)) { e.preventDefault(); onclick(); } } });
    };
    const to = (key, text) => link(text, () => { focusOn(key); drawn.find((p) => p.key === key).button.click(); });
    const apps = ['slack', 'discord'].filter((service) => b[`${service}App`]);
    const works = (service) => b[`${service}App`].status === 'ok';
    const open = apps.filter((service) => works(service) && choices.some((c) => c.key === `talk-${service}` && !['dm', 'channels'].includes(c.now)));
    const its = tools?.list?.filter((t) => t.state !== 'removing' && t.bots.includes(b.name)) ?? [];
    const [use, not] = [true, false].map((yes) => its.filter((t) => (toolWorks(t) && canAct(b, t)) === yes).map(nameOf));
    const own = b.checkIns;
    sum.replaceChildren(`${b.displayName || b.name} answers `, to(`talk-${open[0] ?? apps[0] ?? 'slack'}`, open.length ? `you, and others on ${all(open.map((service) => SERVICE[service]))}` : 'only you'), '. ',
      ...apps.filter((service) => !works(service)).flatMap((service) => [link(`Its ${SERVICE[service]} app has stopped working`, () => drawn.find((p) => p.key === service).open()), '. ']), 'It ', ...choices.some((c) => c.key === 'web') ? [to('web', b.noWeb ? 'doesn’t search the web' : 'searches the web')] : ['searches the web'],
      ...tools?.list ? [' and uses ', link(use.length ? all(use) : not.length ? 'no tools right now' : 'no tools yet', () => { if (drawn.some((p) => p.key === 'add-tool')) focusOn('add-tool'); else toPage('tools')(); }), ...use.length && not.length ? [`, but not ${all(not)} right now`] : []] : [],
      '. It ', to('first', own?.on ? `may message you ${['', 'once', 'twice', 'three times'][own.perDay]} a day` : 'never messages you first'), '.');
  };
  const tellList = tellTools;
  let told;
  tellTools = () => { tellRules(); tellList(); const now = JSON.stringify(tools); if (now !== told) { told = now; tellIts(); tellSum(); } }; // keeps the place of someone who is tabbing
  focusOn = (key) => {
    const its = drawn.find((p) => p.key === key) ?? drawn[0];
    if (its.folded) its.folded.open = true; // what is folded away can't have the keyboard
    its.button.focus();
  };
  tellTools();
  choosePart = (moved = false) => {
    if (!drawn.some(({ key }) => key === part)) { part = 'look'; delete $('settings-body').dataset.open; }
    const now = drawn.find(({ key }) => key === part);
    if (!now.page) delete $('settings-body').dataset.open; // a choice on the page itself: an old entry of the browser's history can name one
    for (const { key, page } of drawn) if (page) page.hidden = key !== part;
    if (now.page) $('sheet-title').textContent = now.title;
    if (!moved) return;
    seat('settings');
    if (!$('settings-body').dataset.open) return focusOn(part);
    $('bot-parts').scrollTop = 0;
    $('sheet-title').focus({ preventScroll: true });
  };
  choosePart();
  if (held && !$('settings-body').dataset.open) focusOn(held);
  const same = writing && making?.find(writing.dataset.key);
  if (same) { same.focus({ preventScroll: true }); if (typeof caret === 'number') same.setSelectionRange?.(caret, caret); }
  return colour;
}

/** Facts come from bots, so they are only ever set as text. Without `memory` none are left on the page, hidden or not. */
let remembered;
function renderMemory(memory) {
  const now = JSON.stringify(memory);
  if (now === remembered) return; // keep the buttons someone may be pressing
  remembered = now;
  const { facts, suggestions } = memory ?? { facts: [], suggestions: [] };
  const some = facts.length + suggestions.length > 0;
  show('memory', !!memory);
  show('known', !!memory);
  show('know-waits', suggestions.length > 0);
  $('known-list').replaceChildren(...memory ? [
    ...suggestions.length ? [line(suggestions.length > 1 ? `Your bots suggest ${suggestions.length} things to remember` : `${suggestions[0].bot ?? 'A bot'} suggests something to remember`, suggestions[0].text, openKnow)] : [],
    ...facts.length || !suggestions.length ? [line(facts.length === 1 ? 'One thing about you' : facts.length ? `${facts.length} things about you` : 'Nothing yet', facts.length ? facts.slice(0, 2).map((f) => f.text).join(' · ') : 'When a bot suggests something, you decide.', openKnow)] : [],
  ] : []);
  $('memory-text').textContent = suggestions.length ? 'Your bots suggest sharing these with all of them. Nothing is shared unless you save it.'
    : facts.length ? 'All your bots can use these.' : 'Nothing yet. When a bot suggests something, you decide here or in chat.';
  $('memory-used').textContent = some ? 'Your bots can use what you saved anywhere you call them, including channels where others read their answers.' : '';
  $('memory-tools').textContent = some ? 'When a bot uses a tool you connected, it may send what you saved to the company behind that tool. Forgetting it here doesn’t erase their copy. Connect only tools you trust.' : '';
  show('memory-used', some);
  show('memory-tools', some);
  const make = (tag, textContent, more = {}) => Object.assign(document.createElement(tag), { textContent, ...more });
  const row = (f, words, actions) => {
    const li = document.createElement('li');
    const buttons = make('div', '', { className: 'row' });
    buttons.append(...actions.map(([label, action, className]) => {
      const b = make('button', label, { className, onclick: () => savedBy(async () => {
        const r = await call(`/api/memory/${action}`, { id: f.id });
        if (r.status === 'full') throw Object.assign(new Error(), { code: 'memory_full' });
      }, { save: 'Saved.', forget: 'Forgotten.', discard: 'Discarded.' }[action]) });
      b.ariaLabel = `${label}: ${f.text}`; // read out by itself, "Save" doesn't say what
      return b;
    }));
    li.append(...words, buttons);
    return li;
  };
  $('memory-suggestions').replaceChildren(...suggestions.map((f) => row(f, [make('p', `${f.bot ?? 'A bot'} suggests`, { className: 'from' }), make('p', f.text, { className: 'fact' })], [['Save', 'save', 'small'], ['Discard', 'discard', 'quiet small']])));
  $('memory-facts').replaceChildren(...facts.map((f) => row(f, [make('p', f.text, { className: 'fact' })], [['Forget', 'forget', 'quiet small']])));
  show('memory-suggestions', suggestions.length > 0);
  show('memory-saved', facts.length > 0 && suggestions.length > 0);
  show('memory-facts', facts.length > 0);
}

/** The person's tools, as the server has them now. Only the newest look is shown, and only to the person it was about. Returns what this one found. */
async function loadTools() {
  const mine = ++listed;
  const still = samePersonStill();
  let found = { failed: true };
  try {
    const r = await call('/api/connections/list', {});
    if (Array.isArray(r.tools)) found = { open: r.open === true, list: r.tools, presets: Array.isArray(r.presets) ? r.presets : [], everyday: Array.isArray(r.everyday) ? r.everyday : [], acts: Array.isArray(r.acts) ? r.acts : [] };
  } catch (err) {
    if (err.code === 'not_configured') found = { open: false, list: [], off: true };
  }
  if (mine === listed && still()) tools = found;
  return found;
}
/** Nothing waits for it: the page can do without. */
async function lookAtTools() {
  await loadTools();
  render();
}

const HOW = { key: 'Connected with your key.', sign_in: 'Connected with your sign-in.', none: 'Connected. It needs no key.' };
const STATES = { off: 'Off for now: your bots can’t use it here yet. Your key or sign-in stays saved until you disconnect it.', address: 'Your bots can’t use it: its address has a ? in it, and archie can’t ask you to approve calls to an address like that. Disconnect it, then connect it without that part.', sign_in_again: 'Your bots can’t use it until you sign in again.', failed: 'Connecting it didn’t finish. Connect it again.', removing: 'Not fully off yet. A bot that’s already running may still use it. We finish before your bots next start.' };
/** What turning it on means, next to the switches: archie's own requests to the tool come before any card, and a card shows the whole address. */
const CONTACT = (t) => `Turning it on for a bot lets archie contact this address ${{ key: 'with your key ', sign_in: 'with your sign-in ' }[t.auth] ?? ''}without asking you each time: to start up, see what the tool offers, and finish. Each thing the bot then does with it waits for your Allow. That message shows the whole address in your chat, so turn it on only if nothing in the address is secret.`;
/** The same in a few words, on its row. */
const SHORT = { off: 'Off for now', address: 'Can’t be used: its address has a ? in it', sign_in_again: 'Needs you to sign in again', failed: 'Connecting it didn’t finish', removing: 'Not fully off yet' };
const shownState = (t) => (t.state === 'ready' && t.off ? 'off' : t.state);
/** What is in that list for this key, if what it shows is still the same: it keeps the place of someone in it, and a question they have open there. */
function sameOr(id, key, shows, draw) {
  const now = JSON.stringify(shows);
  const had = [...$(id).children].find((el) => el.dataset.key === key && el.dataset.drawn === now);
  if (had) return had;
  const el = draw();
  Object.assign(el.dataset, { key, drawn: now });
  return el;
}
/** Puts these in that list without touching the ones already in their place. */
function inPlace(id, all) {
  for (const el of [...$(id).children]) if (!all.includes(el)) el.remove();
  all.forEach((el, i) => { if ($(id).children[i] !== el) $(id).insertBefore(el, $(id).children[i] ?? null); });
}
/** The connected tools: a row for each, and what its window shows. */
function drawTools() {
  const { open = false, list = [] } = tools ?? {};
  const bots = state?.bots ?? [];
  const called = (name) => state?.bots.find((b) => b.name === name)?.displayName || name;
  const make = (tag, textContent, more = {}) => Object.assign(document.createElement(tag), { textContent, ...more });
  const rows = list.map((t) => sameOr('tool-list', `tool:${t.name}`, [nameOf(t)], () => {
    const li = line(nameOf(t), '', () => { notice(); openWindow(`tool:${t.name}`); });
    li.children[0].ariaHasPopup = 'dialog';
    return li;
  }));
  const pages = list.map((t) => sameOr('tool-parts', `tool:${t.name}`, [open, bots.map((b) => [b.id, b.name, b.displayName, b.avatarId, canAct(b, t)]), nameOf(t), t.url, t.auth, t.state, t.bots, t.everyday, !!appFor(t.url)], () => {
    const page = make('section', '');
    page.append(make('p', t.everyday ? 'Looked up by archie itself' : t.acts ? 'Done by each bot with its own app' : t.url, { className: 'at' }), make('p', '', { className: 'how' }));
    const users = bots.filter((b) => t.bots.includes(b.name));
    page.append(make('h3', users.length ? 'Used by' : 'No bot uses it yet'));
    if (users.length) {
      const its = make('ul', '', { className: 'lines' });
      its.append(...users.map((b) => {
        const li = make('li', '', { className: 'offered' });
        const off = make('button', 'Remove', { type: 'button', className: 'quiet small', onclick: () => takeTool(b.id, t.name, inItsWindow(t.name)) });
        off.ariaLabel = `Remove: ${called(b.name)}`;
        off.dataset.off = 'yes';
        li.append(smallFace(b, bots.indexOf(b)), make('span', canAct(b, t) ? called(b.name) : `${called(b.name)}: its own ${nameOf(t)} app isn’t working`, { className: 'words' }), off);
        return li;
      }));
      page.append(its);
    }
    const others = bots.filter((b) => !users.includes(b) && mayAdd(b, t));
    if (open && others.length && !['removing', 'address'].includes(t.state)) { // with such an address it can't be turned on
      const add = dropdown('Add it to a bot', others.map((b) => [b.id, called(b.name)]), '');
      add.onchange = () => { const id = add.value; add.value = ''; return giveTool(id, `have:${t.name}`, inItsWindow(t.name)); };
      page.append(make('h3', 'Add it to a bot'), add);
    }
    if (t.everyday) page.append(make('p', `archie looks this up itself, ${t.name === 'pages' ? 'mostly without asking you' : 'without asking you each time'}. ${t.everyday}`, { className: 'hint' }));
    if (t.acts) page.append(make('p', `Only a bot with its own working ${nameOf(t)} app can have this, and it can do what that app may do. ${ACTS_ASK}`, { className: 'hint' }));
    const row = make('div', '', { className: 'row' });
    const button = (label, onclick, className = 'quiet small') => { const b = make('button', label, { className, onclick }); b.ariaLabel = `${label}: ${t.name}`; row.append(b); return b; };
    if (open && !['removing', 'address'].includes(t.state)) {
      if (t.auth === 'key') button('Use a new key', () => newKey(t));
      else if (t.state !== 'ready' && !offActs(t)) button(t.auth === 'sign_in' ? 'Sign in again' : 'Connect again', () => connectTool({ name: t.name, url: t.url }), 'small');
      if (appFor(t.url)) button('Use a new client ID or secret', () => newKey(t));
    }
    const remove = () => changeTool('remove', { name: t.name });
    const sure = make('div', '', { tabIndex: -1, hidden: true });
    const ask = make('p', `Disconnect ${nameOf(t)}? Your bots don’t get it any more${['key', 'sign_in'].includes(t.auth) ? `, and archie forgets your ${t.auth === 'key' ? 'key' : 'sign-in'} for it` : ''}. One that’s already running may still use it until it next starts. You can connect it again later.`, { className: 'job' });
    const first = button(t.state === 'removing' ? 'Finish now' : 'Disconnect', t.state === 'removing' ? remove : () => {
      first.hidden = true;
      sure.hidden = false;
      sure.focus({ preventScroll: true }); // the question, not its button: a key held down would answer it
    });
    const answered = () => { sure.hidden = true; first.hidden = false; first.focus({ preventScroll: true }); };
    const yes = make('button', 'Yes, disconnect it', { className: 'small', onclick: () => { answered(); return remove(); } });
    const no = make('button', 'Keep it', { className: 'quiet small', onclick: answered });
    for (const b of [first, yes, no]) b.dataset.off = 'yes';
    const answers = make('div', '', { className: 'row' });
    answers.append(yes, no);
    sure.append(ask, answers);
    page.append(row, sure);
    return page;
  }));
  inPlace('tool-list', rows);
  inPlace('tool-parts', pages);
  list.forEach((t, i) => {
    const saving = working && slow === t.name;
    const page = $('tool-parts').children[i];
    page.hidden = opened !== `tool:${t.name}`;
    page.children[1].textContent = saving ? SAVING : STATES[shownState(t)] ?? HOW[t.auth] ?? 'Connected.';
    $('tool-list').children[i].children[0].children[0].children[1].textContent = saving ? 'Saving your change' : SHORT[shownState(t)] ?? (!open ? 'Can’t be used now' : t.bots.length ? `Used by ${all(t.bots.map(called))}` : 'No bot uses it yet');
  });
}
/** Giving a tool to a bot, or taking it away, from that tool's window: where that is, where the keyboard goes and how it is told. */
const inItsWindow = (name) => ({
  here: () => shown === 'tools' && opened === `tool:${name}`,
  back: () => ([...$('tool-parts').children].find((page) => !page.hidden)?.querySelector('.drop') ?? $('sheet-title')).focus({ preventScroll: true }),
  say: (text) => notice(text, true),
});
/** A well-known tool by the name people know it by. */
const nameOf = (t) => bare([...tools?.presets ?? [], ...tools?.everyday ?? [], ...tools?.acts ?? []].find((p) => p.name === t.name && p.url === t.url)?.label ?? t.name);
/** What a bot does with its own app is only for one whose app there works, and can't be added or connected again while it is off here (the server refuses both). Anything else is for every bot. */
const offActs = (t) => !!t.acts && t.state === 'off';
const mayAdd = (b, t) => !offActs(t) && canAct(b, t);
const canAct = (b, t) => !t.acts || b[{ discord: 'discordApp', slack: 'slackApp' }[t.acts]]?.status === 'ok';
const ACTS_ASK = 'Each change waits for your Allow, unless you let the bot work on its own, and one that can’t be undone says so. Looking something up can ask too where others read the answer. Names, and messages that everybody there can read anyway, mostly don’t.';
const bare = (label) => label.replace(/ \(.*/, ''); // without what it is for
const ABOUT = { linear: 'Issues and projects', notion: 'Pages and databases', sentry: 'Errors in your apps', monday: 'Boards and tasks', cloudflare: 'Your sites and Workers', supabase: 'Your databases', honeycomb: 'How your services are doing', exa: 'Search the web', github: 'Issues, pull requests and code', stripe: 'Payments and customers', intercom: 'Conversations with customers', posthog: 'How people use your product' };
/** What a well-known tool is for, in a few words. */
const aboutOf = (p) => ABOUT[p.name] ?? /\((.*)\)/.exec(p.label)?.[1].replace(/^./, (c) => c.toUpperCase());
function unconnected() {
  const { list = [], presets = [] } = tools ?? {};
  const host = (u) => { try { return new URL(u).hostname; } catch { return null; } };
  const have = new Set(list.flatMap((t) => [t.name, host(t.url)]));
  return presets.filter((p) => !have.has(p.name) && !have.has(host(p.url)));
}
/** The one list to connect a new tool from. A pick only fills in the form: connecting stays a press of Connect, after the warnings. */
function drawNew() {
  const left = unconnected();
  const now = JSON.stringify(left.map((p) => p.name));
  if ($('connect-new').dataset.drawn === now) return;
  $('connect-new').dataset.drawn = now;
  const how = (p) => ({ key: 'Needs a key', open: 'No account and no key', app: 'Takes a few minutes to set up' })[p.how] ?? 'You sign in on its own page';
  const pick = dropdown('Connect a new tool', [...left.map((p) => [`new:${p.name}`, bare(p.label), [aboutOf(p), how(p)].filter(Boolean).join('. ')]), ['own', 'Another one, by its address', 'For a tool that isn’t listed']], '');
  pick.onchange = () => {
    const p = left.find((one) => pick.value === `new:${one.name}`);
    goal = null; // from here it is for no bot yet
    pick.value = '';
    if (p || connecting) pickPreset(p); // what was typed for one of their own is still there
    notice();
    openWindow('new');
  };
  $('connect-new').replaceChildren(pick);
}
/** The form asks for the ID and secret of an app of theirs, not for a key. */
const takesApp = () => !!$('tool-client').required;
/** The steps and the field for a tool that needs an app of their own there, or the plain form. */
function appForm(p) {
  const app = p?.how === 'app';
  for (const id of ['tool-app', 'tool-app-id']) show(id, app);
  show('tool-where', !app);
  $('tool-client').required = $('tool-key').required = app;
  $('tool-client').value = '';
  $('tool-app-back').value = (app && p.back) || '';
  $('tool-app-does').textContent = (app && p.does) || '';
  if (app) $('tool-app-make').href = p.make;
  $('tool-key-label').textContent = app ? 'Client secret' : KEY_LABEL;
}
const KEY_LABEL = 'Key, if the tool gives you one';
$('tool-app-back').onfocus = () => $('tool-app-back').select(); // to copy it whole
/** Fills in the form for a well-known tool. Without one it is empty. */
function pickPreset(p) {
  connecting = p ? bare(p.label) : null;
  $('tool-name').value = p?.name ?? '';
  $('tool-url').value = p?.url ?? '';
  $('tool-key').value = '';
  appForm(p);
  show('tool-key-where', !!p);
  if (!p) return;
  $('tool-key-where').textContent = p.how === 'key' ? `${connecting} needs a key. ${p.key ?? ''}`.trim()
    : p.how === 'app' ? 'archie keeps it sealed, uses it only to sign you in to Google, and never gives it to your bots.'
    : p.how === 'open' ? `${connecting} needs no account and no key. Leave the key empty.` : `You’ll sign in on ${connecting}’s own page. Leave the key empty.`;
}
function renderTools() {
  const { open, list, failed, off } = tools ?? {};
  const t = list?.find((x) => opened === `tool:${x.name}`);
  if (opened && tools && !failed && !working && !(opened === 'new' ? open : t)) { // disconnected, or no longer open to them: its window goes. What someone is typing stays through a look that failed
    opened = null;
    if (!closing && !leave()) placed = null;
  }
  $('tools-text').textContent = !tools ? 'Looking up your tools…'
    : failed ? 'We couldn’t look up your tools just now.'
    : off ? PROBLEMS.not_configured
    : state.machine === 'starting' ? `${atWork()}${state.waiting && list.length ? ' You can still turn tools off or disconnect them.' : ''}`
    : open ? '' : list.length ? 'Tools aren’t open to you right now, so your bots can’t use these. You can turn them off or disconnect them.' : PROBLEMS.tool_not_open;
  show('tools-text', !!$('tools-text').textContent);
  show('tools-retry', !!failed);
  show('available', !!open);
  drawTools();
  drawNew();
  const some = $('tool-list').children.length > 0;
  show('connected', some);
  show('tool-none', !!open && !some);
  show('tool-about', !connecting);
  const b = botFor(goal);
  $('tool-for').textContent = b ? `Once it’s connected, ${b.displayName || b.name} may use it. ${goal.page ? 'Your other bots can’t until you add it to them.' : 'If you had this tool already, bots that use it now keep it.'}` : '';
  show('tool-for', !!b);
  if (opened) $('sheet-title').textContent = opened !== 'new' ? (t ? nameOf(t) : opened.slice(5)) : connecting ? `Connect ${connecting}` : 'Connect your own';
  return 'sun';
}

/** The page has its own words for what goes wrong with a tool. */
const toolCode = (code) => (Object.hasOwn(PROBLEMS, `tool_${code}`) ? `tool_${code}` : code);
const askTools = (path, body) => call(path, body).catch((err) => { throw Object.assign(new Error(), { code: toolCode(err.code) }); });
const SAVING = 'Saving your change. This can take a few minutes.';
let slow = null; // the tool being changed while the machine waits for room: that is said at the tool as well
/** One change to a tool. It may have worked in part, so what the server has afterwards decides what is said. */
const changeTool = (action, body) => {
  slow = state.waiting ? body.name : null;
  return act(async () => {
    let wrong = null;
    try { await askTools(`/api/connections/${action}`, body); } catch (err) { wrong = err; }
    const found = await loadTools(); // not `tools`: another look may be newer
    slow = null;
    if (!wrong) return;
    const t = found.list?.find((x) => x.name === body.name);
    if (action === 'remove' && found.list && !found.off && !t) return; // it is gone all the same
    if (wrong.code === 'no_room' && action !== 'enable') throw Object.assign(new Error(), { code: 'tool_off_no_room' }); // saved before the machine was needed
    const off = t && (action === 'disable' ? !t.bots.includes(body.bot) : action === 'remove' && t.state === 'removing');
    throw off ? Object.assign(new Error(), { code: 'tool_off_later' }) : wrong;
  }, slow ? SAVING : '');
};
/** What a bot can be given on its own page: what is connected, archie's own look-ups, and what has to be connected first. */
function toolChoices(b) {
  const { list = [], everyday = [], acts = [] } = tools;
  const free = (e) => !list.some((t) => t.name === e.name || t.url === e.url);
  return [
    ...list.filter((t) => !['removing', 'address'].includes(t.state) && !t.bots.includes(b.name) && mayAdd(b, t)).map((t) => [`have:${t.name}`, nameOf(t), t.everyday ? 'Look-up, no account' : t.acts ? 'With its own app' : 'Connected already']),
    ...acts.filter((e) => free(e) && canAct(b, e)).map((e) => [`look:${e.name}`, e.label, 'With its own app']),
    ...everyday.filter(free).map((e) => [`look:${e.name}`, e.label, 'Look-up, no account']),
    ...unconnected().map((p) => [`new:${p.name}`, bare(p.label), [aboutOf(p), 'Connect it first'].filter(Boolean).join('. ')]),
    ['own', 'Another one, by its address', 'For a tool that isn’t listed'],
  ];
}
/** Where a tool is given or taken when that is asked on the bot's own page. */
const onItsPage = (id) => ({ here: () => onPageOf(id), back: () => focusOn('add-tool'), say: saved });
/** Lets a bot use a tool, from its own page or the tool's window: asked first, with what that means. One that isn't connected goes to its form, and to the bot in the same step. */
async function giveTool(id, pick, at = onItsPage(id)) {
  const find = () => {
    const b = state?.bots.find((one) => one.id === id);
    const name = pick.slice(5);
    const t = pick.startsWith('have:') ? tools?.list?.find((one) => one.name === name && !['removing', 'address'].includes(one.state)) : [...tools?.everyday ?? [], ...tools?.acts ?? []].find((one) => one.name === name);
    return b && t && mayAdd(b, t) && { b, t, rests: JSON.stringify([b.name, t.mark, t.name, t.url, t.auth, t.state, t.asks, t.everyday ?? t.sends, t.acts]) };
  };
  at.say();
  if (pick === 'own' || pick.startsWith('new:')) {
    const p = tools?.presets?.find((one) => pick === `new:${one.name}`);
    want = 'tools'; // straight to the form, over Tools: closing it, or Back, leads here again
    opened = failure = finishing = null;
    notice();
    pickPreset(p);
    goal = { bot: id, page: true }; // whatever this form connects, also under another name or address than it was filled in with
    return openWindow('new', p ? pick : 'new');
  }
  const has = find();
  if (!has) return at.back();
  const { b, t } = has;
  const who = b.displayName || b.name;
  const title = nameOf(t);
  const sends = t.everyday ?? t.sends;
  const texts = t.acts ? [`It could then do in ${title} what its own app there may do, when you ask it to.`, ACTS_ASK] : sends ? [`archie looks this up itself, ${t.name === 'pages' ? 'mostly without asking you' : 'without asking you each time'}.`, sends]
    : [`It could then look things up in ${title} and work with it for you, and may send it what you saved.`, t.asks && CONTACT(t), appFor(t.url)?.does].filter(Boolean);
  if (!await sure({ title: `Let ${who} use ${title}?`, texts, yes: 'Let it' })) { if (state && at.here()) at.back(); return; }
  const still = samePersonStill();
  await loadTools(); // it may have been changed elsewhere
  if (!still() || !at.here()) return;
  if (find()?.rests !== has.rests) { render(); at.back(); return at.say('Nothing was saved: your tools changed in the meantime. This is how they are now.'); }
  if (pick.startsWith('have:')) await changeTool('enable', { name: t.name, bot: b.name, id, mark: t.mark }); // the server checks it is still that very one
  else await act(async () => { try { await askTools('/api/connections', { name: t.name, url: t.url, bot: id, onlyNew: true }); } finally { await loadTools(); } });
  const now = tools?.list?.find((one) => one.name === t.name && one.url === t.url);
  if (!at.here()) return;
  at.back();
  if (now?.bots.includes(b.name) && $('notice').hidden) at.say(usable(now) ? `${who} can use ${title} from its next message.` : `${who} may use ${title}, but it can’t be used right now.`);
}
/** Takes it away from this one bot. It stays connected. */
async function takeTool(id, name, at = onItsPage(id)) {
  const b = state?.bots.find((one) => one.id === id);
  const t = tools?.list?.find((one) => one.name === name);
  at.say();
  if (!b || !t) return;
  await changeTool('disable', { name, bot: b.name });
  if (!at.here()) return;
  at.back();
  if ($('notice').hidden && tools?.list && !tools.list.some((one) => one.name === name && one.bots.includes(b.name))) at.say(`${b.displayName || b.name} can’t use ${nameOf(t)} any more.`);
}
const onPageOf = (id) => shown === 'settings' && !!state && state.bots.find((b) => b.id === id)?.name === setting;
const usable = (t) => t.state === 'ready' && !t.off;
function newKey(tool) {
  notice();
  askKey(tool);
}
/** The well-known tool at that address, if it needs an app of theirs. */
const appFor = (url) => tools?.presets?.find((p) => p.how === 'app' && new URL(p.url).hostname === new URL(url).hostname);
/** The form for a tool they had before: only its key is missing. */
function askKey({ name, url }) {
  const app = appFor(url);
  pickPreset({ ...(app ?? { label: name }), name, url });
  if (!app) show('tool-key-where', false);
  openWindow('new');
  $(app ? 'tool-client' : 'tool-key').focus();
}
/** Connected isn't always usable: while approvals are on, only some tools are. */
const connectedText = (name, key) => (tools?.list?.some((t) => t.name === name && (t.off || t.state === 'off'))
  ? `${name} is connected, but your bots can’t use it here yet.`
  : `${name} is connected. Now add it to a bot.${key ? ' We haven’t tried your key.' : ''}`);
const AT_TOOL = 'at-tool'; // which tool this tab went to sign in at: its name, with ' known' after it if that was a well-known one at its own address
const FOR_CHAT = 'for-chat'; // what a link from the chat asked for, while this tab is away to sign in: { tool, was, bot, surface }, and the state of a sign-in to archie
let goal = null; // the same, while it is being done here. tool, was, url: that very one, or whichever is connected next. bot: an id, so it is one person's. page: asked on that bot's page. Only while its form is open, where it says so
const botFor = (asked) => state?.bots.find((b) => b.id === asked?.bot);
/** It is connected. If the chat asked for that, the server has let the bot use it in the same step: the list says so, and the way back is shown. */
async function connected(name, key, asked) {
  const still = samePersonStill();
  await loadTools();
  if (!still()) return;
  const t = tools?.list?.find((x) => x.name === name);
  const b = botFor(asked);
  if (t && b && asked.page) {
    opened = goal = null;
    openSettings(b);
    const on = t.bots.includes(b.name);
    saved(`${nameOf(t)} is connected${on && usable(t) ? `, and ${b.displayName || b.name} can use it from its next message` : on ? ', but it can’t be used here yet' : '. Add it under Its tools'}.${key ? ' We haven’t tried your key.' : ''}`);
    return;
  }
  if (t && want === 'tools') { // on with who may use it. Its window takes the place of the form
    if (opened) placed = null;
    pressed = opened = `tool:${name}`;
  }
  notice(b && t?.bots.includes(b.name) && t.state === 'ready' && !t.off ? `${name} is connected, and ${b.displayName || b.name} can use it from its next message.${key ? ' We haven’t tried your key.' : ''}` : connectedText(name, key), true);
  if (!b || !CHATS[asked.surface]) return;
  const { title, url } = CHATS[asked.surface];
  $('notice').append(' ', Object.assign(document.createElement('a'), { textContent: `Back to ${title}`, href: url(state.chats.find((c) => c.surface === asked.surface)?.workspaceId ?? '') }));
}
/** Straight on with the tool that was picked in the chat: to its own sign-in, or to where its key goes. */
async function goOn(asked) {
  const still = samePersonStill();
  want = 'tools';
  const { open, list = [], presets = [] } = await loadTools();
  if (!still()) return;
  render();
  if (!open) return; // the page says why
  const t = list.find((x) => x.name === asked.tool);
  if (botFor(asked) && t && ['ready', 'off', 'address'].includes(t.state)) { openWindow(`tool:${t.name}`); notice(connectedText(t.name), true); return; } // done already: nothing is turned on twice
  // The server says which one that is. Another bot, or another tool by that name, than the one they picked: nobody is asked for a key for that.
  const pick = await askTools('/api/connections/picked', { tool: asked.tool, was: asked.was, bot: asked.bot }).catch(() => null);
  if (!still()) return;
  if (!pick) { notice('Your bots or tools have changed since you opened that form, or you’re signed in here as somebody else. Open it again with /archie tools.'); return; }
  goal = { ...asked, url: pick.url };
  const p = pick.url && !pick.again && presets.find((x) => x.url === pick.url);
  if (p) pickPreset(p);
  if (pick.url && !pick.key) { await connectTool({ name: pick.name, url: pick.url }); return; }
  if (!p && pick.url) askKey(pick); else openWindow('new');
  const at = $(!pick.url ? 'tool-name' : !takesApp() ? 'tool-key' : 'tool-client');
  at.scrollIntoView({ block: 'center' });
  at.focus();
}
async function connectTool(tool) {
  let key = false; // what is missing is a key
  let code = null;
  let asked = null;
  const still = samePersonStill();
  await act(async () => {
    asked = goal && (!goal.tool || (goal.tool === tool.name && goal.url === tool.url)) ? goal : null;
    const r = await askTools('/api/connections', asked ? { ...tool, bot: asked.bot, ...(asked.tool && { was: asked.was }), ...(asked.page && { onlyNew: true }) } : tool).catch((err) => { key = /_(needs_app|bad_app_id|needs_key|bad_key|no_issuer|no_sign_in|not_accepted)$/.test(err.code); code = err.code; throw err; });
    if (!still()) return; // someone else is signed in here by now
    if (r.signIn) {
      const to = URL.canParse(r.signIn) ? new URL(r.signIn) : null;
      if (to?.protocol !== 'https:') throw Object.assign(new Error(), { code: 'failed' });
      sessionStorage.setItem(AT_TOOL, `${tool.name}${tools?.presets?.some((p) => p.name === tool.name && p.url === tool.url) ? ' known' : ''}`);
      if (asked) sessionStorage.setItem(FOR_CHAT, JSON.stringify(asked));
      notice(`Taking you to ${to.hostname} to sign in…`, true);
      location.assign(to.href);
      return;
    }
    $('tool-name').value = $('tool-url').value = '';
    appForm();
    show('tool-key-where', false); // it was about the one that is connected now
    connecting = null;
    if (asked) goal = null;
    await connected(tool.name, tool.key, asked);
    if (!still()) return;
    $('notice').scrollIntoView({ block: 'nearest' });
  }, 'Connecting…');
  if (key && still() && shown === 'tools' && tools?.open) {
    if (opened !== 'new' && asked && !asked.page) goal = asked; // straight from the chat: this form is the rest of the same request
    if (opened !== 'new' || (code === 'tool_needs_app' && !takesApp())) askKey(tool); // it came from the list, or from the chat, or its address was typed
    show('notice', true);
    $(!takesApp() || code === 'tool_bad_key' ? 'tool-key' : 'tool-client').focus();
  }
}

/** When a bot wakes by itself next, from what is really set up for it. */
function wakeText(id) {
  if (state.paused) return 'Paused';
  if (!wakes || !comingShown) return ''; // a watched address was typed in a chat too
  const on = wakes.filter((t) => t.botId === id && t.enabled && t.nextRunAt && (t.kind !== 'event' || state.events));
  const next = on.filter((t) => !looksFor(t)).map((t) => new Date(t.nextRunAt)).sort((a, b) => a - b)[0];
  const watch = on.find((t) => t.kind === 'watch');
  if (next) return `Wakes ${whenText(next)}`;
  if (watch) return `Watches ${new URL(watch.spec.url).hostname}`;
  const event = on.find((t) => t.kind === 'event');
  if (event) return { mail: 'Looks for new mail', review: 'Looks for reviews', meeting: 'Looks for meetings' }[event.spec.what];
  return 'Wakes when you message it';
}
/** Today at 9:00, in the person's own words for days and times. */
function whenText(time) {
  const next = new Date(time);
  const days = Math.round((new Date(next).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / 86_400_000);
  const day = days <= 0 ? 'today' : days === 1 ? 'tomorrow' : days < 7 ? next.toLocaleDateString([], { weekday: 'long' }) : next.toLocaleDateString([], { month: 'long', day: 'numeric' });
  return `${day} at ${next.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }).replace(' ', '\u00a0')}`;
}

async function check() {
  tell(await call('/api/claude/check', {}));
}
function tell(r) {
  failure = r.ok ? null : { title: CHECK_TITLES[r.reason] ?? 'That didn’t work', text: r.reason === 'refused' ? `Claude said: ${r.detail}` : CHECKS[r.reason] ?? CHECKS.error };
  if (r.ok && want === 'claude') want = null; // on with the first bot
}

/** Links in the terminal open only if they go to Claude. */
function openLink(_event, uri) {
  const url = URL.canParse(uri) ? new URL(uri) : null;
  if (url?.protocol === 'https:' && /(^|\.)(claude\.ai|claude\.com|anthropic\.com)$/.test(url.hostname)) window.open(url.href, '_blank', 'noopener');
}

/** Claude Code's own sign-in, in a terminal on the person's machine. Resolves when it is over. */
function login() {
  return new Promise((resolve, reject) => {
    const me = {};
    terminalOpen = me;
    failure = null;
    render();
    const term = new Terminal({ cursorBlink: true, fontSize: 14, scrollback: 500, linkHandler: { activate: openLink } });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon(openLink));
    term.attachCustomKeyEventHandler((e) => e.key !== 'Tab'); // Tab leaves the terminal, so the keyboard can't get stuck in it
    term.open($('terminal'));
    fit.fit();
    term.write('Waking up your machine...\r\n');
    const ws = new WebSocket(`${location.origin.replace(/^http/, 'ws')}/api/terminal`);
    ws.binaryType = 'arraybuffer';
    const size = () => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ cols: term.cols, rows: term.rows })); };
    const resized = () => fit.fit();
    const enc = new TextEncoder();
    let over = { code: 'failed' };
    ws.onopen = size;
    term.onResize(size);
    term.onData((text) => { if (ws.readyState === WebSocket.OPEN) ws.send(enc.encode(text)); });
    ws.onmessage = ({ data }) => {
      if (typeof data !== 'string') { term.write(new Uint8Array(data)); return; }
      const msg = JSON.parse(data);
      if (msg.error === 'signed_out' && terminalOpen === me) { signedOut(PROBLEMS.signed_out); return; }
      if (msg.opened && terminalOpen === me) { term.reset(); term.focus(); }
      if (msg.error) over = { code: msg.error };
      if (msg.ended) over = null;
    };
    window.addEventListener('resize', resized);
    $('login-cancel').onclick = () => { over = { cancelled: true }; ws.close(); };
    ws.onclose = () => {
      window.removeEventListener('resize', resized);
      term.dispose();
      if (terminalOpen === me) terminalOpen = null;
      if (!over) resolve(true); else if (over.cancelled) resolve(false); else reject(Object.assign(new Error(), over));
    };
  });
}

const provision = () => act(() => {
  state = { ...state, machine: 'starting' }; // shown at once; the look at the server after this says how it really is
  render();
  return call('/api/provision', {});
}, state.bots.length ? '' : 'Working on your machine…');
const dropKey = () => act(async () => { await call('/api/claude/key/remove', {}); failure = null; });
const home = () => { want = null; failure = null; finishing = null; notice(); render(); };
for (const [id, to] of [['chat', openChat], ['plans', openPlans], ['about', openSettings]]) $(`tab-${id}`).onclick = () => to(state.bots.find((b) => b.name === setting));
$('sheet-close').onclick = shut;
{
  const sheet = $('sheet');
  let beside = false; // a press that began inside and ended next to the window, as in selecting text, closes nothing
  sheet.onpointerdown = ({ target }) => { beside = target === sheet; };
  sheet.onclick = ({ target }) => { if (beside && target === sheet) shut(); };
  sheet.oncancel = (e) => { // Escape. A file field that is left without a choice sends one too
    if (e.target !== sheet) return;
    e.preventDefault();
    shut();
  };
  sheet.onclose = () => { // a browser may close it all the same
    if (sheet.open || !inWindow(shown)) return;
    if (working) seat(shown); // it stays until that is done, with what it says
    else shut();
  };
}
const toPage = (which) => () => { want = which; opened = failure = finishing = null; notice(); render(); };
const toClaude = () => { want = 'claude'; failure = null; notice(); render(); };
$('machine-start').onclick = provision;
$('retry').onclick = () => refresh();
$('login').onclick = () => act(async () => {
  let done;
  try { done = await login(); } catch (err) { failure = { title: 'That didn’t work', text: PROBLEMS[err.code] ?? PROBLEMS.failed }; return; }
  if (!done) return;
  $('doing').textContent = 'Checking with Claude…';
  await check();
});
$('check').onclick = () => act(check, 'Checking with Claude…');
$('key-remove').onclick = dropKey;
$('old-key-remove').onclick = dropKey;
$('own-key').onclick = () => { unfoldKey($('key-form').hidden); if (!$('key-form').hidden) $('key').focus(); };
$('key-form').onsubmit = (e) => {
  e.preventDefault();
  const key = $('key').value;
  $('key').value = '';
  act(async () => tell(await call('/api/claude/key', { key })), 'Checking the key with Anthropic…');
};
$('bot-first').onclick = () => { want = 'bot'; notice(); render(); }; // what was typed before going back is still there
$('bot-name').oninput = typed;
$('bot-job').oninput = typed;
$('bot-work').ontoggle = () => grow($('bot-job'));
$('bot-job').oninvalid = () => { $('bot-work').open = true; }; // the browser can only say so where it is in sight
$('bot-cancel').onclick = () => { fileReads++; newWeb = null; if (brought) startAfresh(); dropShared(); if (state.bots.length) home(); else toClaude(); };
$('bot-form').onsubmit = async (e) => {
  e.preventDefault();
  if ($('bot-job').value && !$('bot-job').value.trim()) { $('bot-job').value = ''; return $('bot-job').reportValidity(); } // only spaces: no job, and not a yes to ours
  const bot = { name: $('bot-name').value, template: startFrom?.value ?? '', job: $('bot-job').value, personality: newVoice?.text, ...(newWeb?.pick && { searches: newWeb.pick.value === 'yes', yesFor: newWeb.yesFor }) };
  const picture = newPicture;
  const file = brought;
  const says = []; // what isn't as the form had it
  fileReads++;
  await act(async () => {
    let off;
    if (file) {
      const { greeting, displayName, notes, plans } = file;
      const { shown, keptOff } = await call('/api/bots/import', { name: bot.name, job: bot.job, personality: bot.personality, searches: bot.searches, yesFor: bot.yesFor, greeting, displayName, notes, plans });
      if (displayName && !shown) says.push(`${bot.name} is made. It doesn’t show the name in its file, ${visible(displayName)}: another of your bots goes by that name, or it can’t be used. Give it one in About, under Look and personality.`);
      off = keptOff;
    } else off = (await call('/api/bots', bot))?.keptOff;
    if (off) says.push(`${bot.name} is made, but it doesn’t search the web: that was chosen for it before. You can change it in About, under Its tools.`);
    if (says.length) notice(says.join(' '));
    // The bot is made. Without its picture it still has its figure, and the picture can be set again in About.
    if (picture?.picked()) {
      try { await call('/api/bots/avatar', { bot: bot.name, ...picture.choice() }); } catch (err) {
        if (err.code === 'signed_out') throw err;
        says.push(`${bot.name} is made, but its picture wasn’t saved. Pick it again in About, under Look and personality.`);
        notice(says.join(' '));
      }
    }
    made = bot;
    dropFile();
    want = 'ready';
    finishing = null;
    dropShared();
    $('bot-name').value = '';
  }, `Making ${bot.name}…`);
  // It went wrong halfway: they stay at that bot, with the file, or they would finish it without what is in there.
  const half = file && brought === file && state?.bots.find((b) => b.name === bot.name && !b.ready);
  if (!half || !['step-bot', 'home'].includes(shown)) return;
  want = 'bot';
  finishing = half.name;
  formFor = half.id;
  if (half.noWeb) newWeb = null; // shown as it was saved
  render();
  $('bot-title').focus({ preventScroll: true });
};
$('ready-more').onclick = () => makeBot();
$('ready-home').onclick = home;
$('to-home').onclick = () => fromRail(home);
$('to-tools').onclick = () => fromRail(toPage('tools'));
$('to-account').onclick = () => fromRail(toPage('account'));
$('to-claude').onclick = toClaude;
$('to-digest').onclick = () => openWindow('digest');
$('to-where').onclick = () => openWindow('where');
$('to-suggest').onclick = () => openWindow('suggest');
$('to-accounts').onclick = $('to-chats').onclick = () => {
  if (want === 'delete') want = null; // over the step they are at, not over that page
  notice();
  openWindow('accounts');
};
$('to-feed').onclick = () => fromRail(openFeed);
$('phone').onclick = () => {
  if (phoneIs === 'home_screen') { location.assign('/how-to#phone'); return; }
  if (!['on', 'off'].includes(phoneIs)) { notice(phoneIs === 'blocked' ? 'Your browser blocks notifications from this page. Allow them in the browser’s settings, then come back here.' : PHONE[phoneIs]); return; }
  const on = phoneIs === 'off';
  act(async () => { await (on ? phone.on(state.phone) : phone.off(state.phone)); notice(on ? 'Notifications are on for this device.' : 'Notifications are off for this device.', true); });
};
/** A notification was pressed: the chat with that bot, or the page as it is. */
function fromPhone(hash) {
  const name = /^#chat=([a-z0-9-]{1,40})$/.exec(hash)?.[1];
  const b = name && state?.bots.find((x) => x.ready && x.name === name);
  if (b && !working && !offer) openBot(b);
  const undo = /^#undo=([a-z0-9-]{1,40})$/.exec(hash)?.[1]; // from /archie undo
  const u = undo && state?.bots.find((x) => x.ready && x.name === undo);
  if (u && !working && !offer) openSettings(u, 'undo');
}
phone.onOpen(fromPhone);
$('to-find').onclick = () => fromRail(openFind);
$('to-know').onclick = () => fromRail(openKnow);
/** One switch for all bots. Pressed twice by mistake nothing is lost, so it isn't asked about. */
function pauseAll() {
  const on = !state.paused;
  act(async () => {
    await call('/api/bots/pause', { on });
    notice(on ? 'Paused. A bot that is in the middle of something still finishes it.' : 'Your bots are back on.', true);
  });
}
$('to-pause').onclick = () => fromRail(pauseAll);
$('to-make').onclick = () => fromRail(() => makeBot());
$('rail-open').onclick = () => railOpen(true);
$('rail-over').onclick = railBack;
document.addEventListener('keydown', ({ key }) => { if (key === 'Escape' && !$('rail-over').hidden) railBack(); });
window.addEventListener('resize', () => { if (window.innerWidth > 900) railOpen(false); }); // there it is always in sight
$('tools-retry').onclick = () => act(loadTools);
for (const id of ['tool-name', 'tool-url']) $(id).oninput = () => show('tool-key-where', false); // typed: no longer the pick
$('tool-form').onsubmit = (e) => {
  e.preventDefault();
  if (working) return;
  const tool = { name: $('tool-name').value.trim(), url: $('tool-url').value.trim(), ...(!takesApp() ? { key: $('tool-key').value.trim() } : { clientId: $('tool-client').value.trim(), clientSecret: $('tool-key').value.trim() }) };
  $('tool-key').value = '';
  connectTool(tool);
};
const toDelete = () => { want = 'delete'; failure = null; finishing = null; $('delete-words').value = ''; notice(); render(); };
$('to-delete').onclick = () => fromRail(toDelete);
$('leave-delete').onclick = toDelete;
$('delete-cancel').onclick = home;
$('delete-words').oninput = () => $('delete-words').setCustomValidity('');
$('delete-form').onsubmit = (e) => {
  e.preventDefault();
  const confirm = $('delete-words').value.trim().toLowerCase(); // phones add capitals and spaces
  if (confirm !== 'delete my account') {
    $('delete-words').setCustomValidity('Type these words: delete my account');
    $('delete-words').reportValidity();
    return;
  }
  if (!working) deleteAccount(confirm);
};
/** The page is cleared first: from here on the account may be going, also if no answer comes back. */
async function deleteAccount(confirm) {
  const chats = state.chats.map(({ surface, workspaceId, id }) => ({ surface, workspaceId, id })); // the ones the page showed
  const more = signOutOfClaude(state.claude);
  welcome('', 'Deleting your account…');
  draw('crew', figures.asleep);
  const mine = session;
  const code = await navigator.locks.request(DELETING, async () => {
    tabs.postMessage('deleting');
    try {
      const r = await call('/api/account/delete', { confirm, chats });
      if (r.deleting === true) {
        welcome('This can take a while. archie tries to send you a direct message when it’s done. You can close this page.', 'Your account is being deleted.');
        $('welcome-more').textContent = more;
        show('welcome-more', true);
        draw('crew', figures.asleep);
        tabs.postMessage('ended');
        return null;
      }
      if (typeof r.error !== 'string') throw new Error('not an answer');
      tabs.postMessage('kept');
      return r.error;
    } catch (err) {
      if (mine !== session) return null;
      if (err.code === 'signed_out') { signedOut(PROBLEMS.signed_out); tabs.postMessage('ended'); return null; }
      unsure = true;
      tabs.postMessage('unsure');
      return 'failed';
    }
  });
  if (!code) return;
  want = 'delete';
  await refresh();
  if (!state) return;
  problem(code);
  $('notice').scrollIntoView({ block: 'nearest' });
}
const signOut = (path, title) => async () => { // also while a sign-in or anything else is going on, which it ends
  welcome('', 'Signing out…');
  draw('crew', figures.asleep);
  const mine = session;
  try { await call(path, {}); } catch (err) {
    if (mine !== session) return; // another tab's news is on the screen
    if (err.code !== 'signed_out' && await refresh() !== 'signed_out') { if (state) problem(err.code); return; } // the session may live on
  }
  answered();
  phone.leave();
  signedOut(OPEN_LINK, title);
  tabs.postMessage('ended');
};
$('logout').onclick = $('leave').onclick = signOut('/api/logout', 'You’re signed out.');
$('logout-all').onclick = $('leave-all').onclick = signOut('/api/logout/everywhere', 'You’re signed out everywhere.');
for (const surface of ['slack', 'discord']) {
  $(`sign-in-${surface}`).onclick = async () => {
    $(`sign-in-${surface}`).disabled = true;
    try { location.assign((await call('/api/sign-in', { surface })).url); } catch (err) { stopped(err.code); }
  };
}
window.addEventListener('resize', typed);
// An iPhone's keyboard lies over the page instead of making it smaller. The chat fits in what is left, so that its field and newest message stay in sight.
window.visualViewport?.addEventListener('resize', () => {
  const { height, scale } = window.visualViewport;
  if (scale > 1.01) return; // zoomed in
  $('bot-tabs').classList.toggle('typing', height < window.innerHeight - 150); // the room is for the messages then
  document.documentElement.style.setProperty('--tall', `${height}px`);
  if (shown === 'chat') window.scrollTo(0, 0);
});
const answer = (add) => () => act(async () => {
  const { id, surface, move } = offer;
  try {
    if ((await call('/api/adding', { add, id, move: add && move === true })).ok !== true) throw Object.assign(new Error(), { code: 'failed' });
  } catch (err) {
    if (refused(err)) answered(); else unasked = true; // it may have arrived all the same: the server knows
    throw err;
  }
  answered();
  want = 'accounts';
  notice(add ? `Added. Your bots ${state.bots.length ? 'now' : 'will'} answer you in ${CHATS[surface]?.title ?? 'that chat'} too.`
    : 'Not added. Nothing was changed.', true);
});
$('adding-yes').onclick = answer(true);
$('adding-no').onclick = answer(false);

const [, token, tool, was, bot] = /^#connect=([A-Za-z0-9_-]+)(?:&tool=([a-z0-9-]{0,20})&was=([a-f0-9.-]{0,60})&bot=([a-z0-9-]{1,40}))?$/.exec(location.hash) ?? []; // with a tool: picked in the chat, to connect for that bot
const change = /^#people(?:=([\da-f-]{36}))?$/.exec(location.hash); // the owner changes who may use archie: the link from the chat, or back from its sign-in
const came = new URLSearchParams(location.search).get('problem');
const account = location.hash === '#account'; // from /archie delete-account
const accountsFirst = location.hash === '#accounts'; // back from signing in again
const code = location.hash.startsWith('#bot=') ? location.hash : sessionStorage.getItem(SHARED); // a bot somebody shared
if (code) { shared = readShared(code); if (shared) sessionStorage.setItem(SHARED, code); }
sent ??= JSON.parse(sessionStorage.getItem(SENT) ?? 'null'); // back from signing in
const fromNotice = location.hash; // '#chat=' and a bot: a notification was pressed
const toolsFirst = location.hash === '#tools'; // back from a tool's sign-in
const [atTool, wellKnown] = sessionStorage.getItem(AT_TOOL)?.split(' ') ?? [];
sessionStorage.removeItem(AT_TOOL);
const kept = JSON.parse(sessionStorage.getItem(FOR_CHAT) ?? 'null');
sessionStorage.removeItem(FOR_CHAT);
let next = kept?.state && location.hash === `#in=${kept.state}` ? kept : null; // only back from the very sign-in it was kept for
const left = performance.getEntriesByType('navigation')[0]?.type === 'back_forward' ? history.state : null; // where they were when they went to another page, such as How to use archie, and now came back from
history.replaceState(null, '', unasked ? '/#add' : change && !change[1] ? '/#people' : '/'); // the link's secret doesn't stay in the address bar or the history
/** A link to one tool: someone who isn't signed in goes to do that first. True: they are already. */
async function here() {
  greet('', 'One moment…');
  draw('crew', figures.asleep);
  try {
    const r = await call('/api/connect', { token, tool: true });
    next = { tool, was, bot, surface: r.surface };
    if (r.here) return true;
    sessionStorage.setItem(FOR_CHAT, JSON.stringify({ ...next, state: new URL(r.url).searchParams.get('state') }));
    location.assign(r.url);
  } catch (err) { stopped(err.code); }
  return false;
}
if (token && bot && !await here()) {
  // on the way to the sign-in, or told why not
} else if (token && !bot) {
  welcome('They live in your chat. Give each one a name and a job, then just message it.');
  show('connect', true);
  show('connect-note', true);
  $('connect').onclick = async () => {
    $('connect').disabled = true;
    try { location.assign((await call('/api/connect', { token })).url); } catch (err) { stopped(err.code); }
  };
} else if (change?.[1]) {
  greet('This is for the person who runs this archie. If you haven’t signed in here lately, you do that first. You see any change before it counts.', 'Who may use archie');
  draw('crew', figures.bots[0].figure);
  show('connect', true);
  show('connect-note', true);
  $('connect').onclick = async () => {
    $('connect').disabled = true;
    try {
      const { list, ready, url } = await call('/api/people/start', { proposal: change[1] });
      if (list || ready) await changePeople(list); else location.assign(url);
    } catch (err) { stopped(err.code); }
  };
} else if (change) {
  await changePeople().catch((err) => stopped(err.code));
} else {
  watchSession();
  const slow = setTimeout(() => { if (shown === null) { greet('', 'One moment…'); draw('crew', figures.asleep); } }, 400);
  const again = sessionStorage.getItem(AGAIN);
  sessionStorage.removeItem(AGAIN);
  if (account) want = 'delete';
  if (again && (accountsFirst || came)) want = again;
  else if (accountsFirst) want = 'accounts';
  if (toolsFirst || (atTool && came) || next) want = 'tools';
  const back = !want && !came && left?.at;
  await refresh();
  clearTimeout(slow);
  if (!want && !came && state) fromPhone(fromNotice);
  if (back && state && placed) {
    const there = () => { history.replaceState(left, ''); comeBack(left); };
    there();
    if (left.at.part?.startsWith('tool:')) { // Tools for now: whether they still have that one is known once the tools are there
      const [at, entry] = [placed, nth]; // Back again can lead to an entry that says the same
      const same = samePersonStill();
      const { list } = await loadTools();
      if (same() && placed === at && nth === entry && !working && !closing && list?.some((t) => left.at.part === `tool:${t.name}`)) there(); else render();
    }
  }
  const still = samePersonStill();
  if (came) {
    if (state && atTool) { // they may try again, or give a key instead
      const { open, list = [], presets = [] } = await loadTools();
      if (kept && still()) goal = kept;
      const had = list.find((t) => t.name === atTool);
      if (still() && open && had && toolCode(came) === 'tool_app_refused' && appFor(had.url)) askKey(had); // signing in again would only send the same ones
      else if (still() && had) openWindow(`tool:${atTool}`); // tried again there it is for no bot yet: that window doesn't name one
      else if (still() && open) { pickPreset(wellKnown && presets.find((p) => p.name === atTool)); openWindow('new'); } // one of their own can have a well-known one's name: its address is typed again
    }
    if (still()) { if (state) problem(atTool ? toolCode(came) : came); else stopped(came); }
  } else if (atTool && toolsFirst && state) {
    await connected(atTool, '', kept);
    render();
  } else if (next && state) await goOn(next);
}
