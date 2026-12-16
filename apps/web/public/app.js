import { Terminal } from '/xterm.js';
import { FitAddon } from '/xterm-fit.js';
import { WebLinksAddon } from '/xterm-links.js';

const $ = (id) => document.getElementById(id);
const show = (id, on) => { $(id).hidden = !on; };
const PROBLEMS = {
  link_expired: 'This link has expired or was already used. Ask archie for a new one in a direct message.',
  start_again: 'That sign-in was started in another browser or took too long. Open the link from your direct message again.',
  cancelled: 'You cancelled the sign-in. Open the link from your direct message to try again.',
  provider_failed: "We couldn't confirm your account just now. Open the link from your direct message to try again.",
  wrong_account: "You're signed in to a different account than the one this link was sent to. Switch accounts, then open the link again.",
  not_invited: 'archie is only for people who were invited, for now. Whoever runs it can add you. After that, ask archie for a new link in a direct message.',
  offer_over: 'That question is no longer open, and this page added nothing. To add the account, open the link from archie again, or ask it for a new one.',
  separate_account: 'That account already has its own archie, so it can’t be added to the one you’re signed in to here. To open its own, log out below, then open the link again.',
  signed_out: 'Your session has ended. Ask archie for a new link in a direct message.',
  not_configured: "This part of archie isn't set up yet.",
  gate_closed: "Signing in to Claude isn't open yet. We're still finishing the safety checks on the machines.",
  no_machine: 'Create your machine first.',
  old_machine: 'Update your machine first.',
  busy: 'Still working on the last step. Give it a moment.',
  too_soon: 'Just checked. Try again in a few seconds.',
  key_in_use: 'Remove your API key first to sign in with a Claude plan.',
  not_an_api_key: "That's a Claude plan token, not an API key. To use your plan, choose “Sign in with my Claude plan”.",
  bad_key: "That doesn't look like an Anthropic API key. It starts with sk-ant-api.",
  bad_name: 'Use only lowercase letters, numbers and dashes in the name, starting with a letter or number.',
  bad_job: 'Describe the job in up to 4,000 characters.',
  name_taken: 'You already have a bot with that name.',
  too_many_bots: "You've reached the limit of 3 bots.",
  too_much_input: 'The sign-in was stopped because too much was pasted in. Try again.',
  too_much_output: 'The sign-in was stopped because of an error. Try again.',
  failed: 'Something went wrong on our side. Try again in a minute.',
};
const CHECKS = {
  not_signed_in: "Claude isn't signed in yet, or the sign-in has expired.",
  key_rejected: "Anthropic didn't accept that key, so we removed it.",
  key_unchecked: "We couldn't check that key with Anthropic just now, so we didn't keep it. Try again in a minute.",
  usage_limit: "You're signed in, but your plan's usage limit is reached for now.",
  busy: "Claude is too busy to answer right now, so we couldn't check. Try again in a minute.",
  error: "We couldn't get an answer from Claude. Check again in a minute.",
};
const notice = (text) => { $('notice').textContent = text ?? ''; show('notice', !!text); };
const problem = (code) => notice(PROBLEMS[code] ?? PROBLEMS.failed);

async function call(path, body) {
  let res;
  try {
    res = await fetch(path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
  } catch {
    throw Object.assign(new Error(), { code: 'failed' });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(), { code: data.error });
  return data;
}

let state = null;
let timer = 0;
let working = false;
let terminalOpen = false;

/** Run one action: its buttons wait, problems are shown, and the page is brought up to date after it. */
async function act(fn) {
  if (working) return;
  working = true;
  notice();
  render();
  try { await fn(); } catch (err) { problem(err.code); }
  working = false;
  await refresh();
}

async function refresh() {
  clearTimeout(timer);
  try {
    state = await call('/api/state');
  } catch (err) {
    if (err.code === 'signed_out') { welcome(state ? PROBLEMS.signed_out : 'Open the link archie sent you in a direct message to start, or to sign in again.'); return; }
    problem(err.code);
  }
  render();
  if (state?.machine === 'starting') timer = setTimeout(refresh, 2000);
}

function welcome(text) {
  state = null;
  show('steps', false);
  show('logout', false);
  show('welcome', true);
  $('welcome-text').textContent = text;
}

function render() {
  if (!state) return;
  const { machine, claude, bots } = state;
  show('welcome', false);
  show('steps', true);
  show('logout', true);
  for (const b of document.querySelectorAll('#steps button')) b.disabled = working || machine === 'starting';
  $('login-cancel').disabled = false;

  $('machine-text').textContent = {
    none: 'A private machine in the cloud where your bots run. Only your bots use it.',
    starting: 'Creating your machine. This can take a minute.',
    ready: 'Ready.',
    old: 'Your machine needs an update before you can sign in to Claude. Your bots and their files stay.',
    failed: "Creating your machine didn't work. Try again; it picks up where it stopped.",
  }[machine];
  show('machine-start', ['none', 'failed', 'old'].includes(machine));
  $('machine-start').textContent = machine === 'old' ? 'Update my machine' : 'Create my machine';

  const ready = machine === 'ready';
  const key = claude.auth === 'api_key';
  $('step-claude').classList.toggle('later', !ready);
  $('step-bot').classList.toggle('later', !ready);
  const when = claude.checkedAt ? ` Last checked ${new Date(claude.checkedAt).toLocaleString()}.` : '';
  $('claude-text').textContent = !state.signInOpen ? PROBLEMS.gate_closed
    : claude.signedIn ? `${key ? 'Using your API key.' : 'Signed in with your Claude plan.'}${when}`
    : claude.checkedAt ? `Not signed in.${when}` : 'Your bots run on your own Claude account.';
  show('claude-ways', ready && state.signInOpen && !key && !terminalOpen);
  $('login').textContent = claude.signedIn ? 'Sign in again' : 'Sign in with my Claude plan';
  show('own-key', state.ownKeyOpen);
  show('terminal-box', terminalOpen);
  show('check', ready && state.signInOpen && !terminalOpen && (claude.checkedAt !== null || key));
  show('key-remove', (ready || machine === 'old') && key);

  $('bots').replaceChildren(...bots.map((b) => Object.assign(document.createElement('li'), { textContent: b.ready ? `${b.name} is ready.` : `${b.name} isn't finished. Create it again with the same name.` })));
  show('bot-form', ready && (bots.length < state.maxBots || bots.some((b) => !b.ready)));
  const pick = $('bot-template');
  if (!pick.options.length) {
    pick.append(...state.templates.map((t) => new Option(t.title, t.id)), new Option('Describe it myself', ''));
    $('bot-job').value = state.templates[0].job;
  }
}

async function check() {
  const r = await call('/api/claude/check', {});
  if (!r.ok) tellCheck(r);
}
function tellCheck(r) {
  notice(r.reason === 'refused' ? `Claude said: ${r.detail}` : CHECKS[r.reason] ?? CHECKS.error);
}

/** Links in the terminal open only if they go to Claude. */
function openLink(_event, uri) {
  const url = URL.canParse(uri) ? new URL(uri) : null;
  if (url?.protocol === 'https:' && /(^|\.)(claude\.ai|claude\.com|anthropic\.com)$/.test(url.hostname)) window.open(url.href, '_blank', 'noopener');
}

/** Claude Code's own sign-in, in a terminal on the person's machine. Resolves when it is over. */
function login() {
  return new Promise((resolve, reject) => {
    terminalOpen = true;
    render();
    const term = new Terminal({ cursorBlink: true, fontSize: 14, scrollback: 500, linkHandler: { activate: openLink } });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon(openLink));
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
      if (msg.opened) { term.reset(); term.focus(); }
      if (msg.error) over = { code: msg.error };
      if (msg.ended) over = null;
    };
    window.addEventListener('resize', resized);
    $('login-cancel').onclick = () => { over = { cancelled: true }; ws.close(); };
    ws.onclose = () => {
      window.removeEventListener('resize', resized);
      term.dispose();
      terminalOpen = false;
      if (!over) resolve(true); else if (over.cancelled) resolve(false); else reject(Object.assign(new Error(), over));
    };
  });
}

$('machine-start').onclick = () => act(() => call('/api/provision', {}));
$('login').onclick = () => act(async () => { if (await login()) await check(); });
$('check').onclick = () => act(check);
$('key-remove').onclick = () => act(() => call('/api/claude/key/remove', {}));
$('key-form').onsubmit = (e) => {
  e.preventDefault();
  const key = $('key').value;
  $('key').value = '';
  act(async () => { const r = await call('/api/claude/key', { key }); if (!r.ok) tellCheck(r); });
};
$('bot-template').onchange = () => { $('bot-job').value = state.templates.find((t) => t.id === $('bot-template').value)?.job ?? ''; };
$('bot-form').onsubmit = (e) => {
  e.preventDefault();
  act(async () => {
    await call('/api/bots', { name: $('bot-name').value, template: $('bot-template').value, job: $('bot-job').value });
    $('bot-name').value = '';
  });
};
$('logout').onclick = async () => { // also while a sign-in is open, which it ends
  if (terminalOpen) $('login-cancel').onclick();
  try { await call('/api/logout', {}); } catch (err) { problem(err.code); }
  await refresh();
};

const token = /^#connect=([A-Za-z0-9_-]+)$/.exec(location.hash)?.[1];
const adding = location.hash === '#add';
const came = new URLSearchParams(location.search).get('problem');
history.replaceState(null, '', '/'); // the link's secret doesn't stay in the address bar or the history
if (token) {
  welcome('First, confirm that this link was sent to you. You’ll sign in with the chat account you got it on.');
  show('connect', true);
  $('connect').onclick = async () => {
    $('connect').disabled = true;
    try { location.assign((await call('/api/connect', { token })).url); } catch (err) { problem(err.code); show('connect', false); }
  };
} else {
  await refresh();
  if (came) problem(came);
  if (adding) await askToAdd();
}

/** Someone signed in here has just signed in to another chat account: add it to the same archie? */
async function askToAdd() {
  let account;
  try { account = await call('/api/adding'); } catch (err) { problem(err.code); return; }
  const service = { slack: 'Slack', discord: 'Discord' }[account.surface];
  $('adding-text').textContent = `Add the ${service} account ${account.name ? `“${account.name}”` : 'you just signed in to'} to the archie you’re signed in to here? It will reach the same bots, and can do everything you can.`;
  show('adding', true);
  const answer = (add, text) => async () => {
    show('adding', false);
    try { await call('/api/adding', { add, id: account.id }); notice(text); } catch (err) { problem(err.code); }
  };
  $('adding-yes').onclick = answer(true, `Added. Your bots now answer you in ${service} too.`);
  $('adding-no').onclick = answer(false, 'Not added. To give that account its own archie, log out below, then open the link again.');
}
