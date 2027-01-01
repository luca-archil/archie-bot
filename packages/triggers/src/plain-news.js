// What archie says by itself when a page changed or something new came up in a tool: in the same words each time, with what was found under them. No model
// reads it, decides about it or writes it, so it uses none of its owner's Claude plan. Whether it is for the owner at all goes by what was saved: the
// sender and the word of a mail (events.js), and the words on a page (pageNews). spec.do is 'message' for these.
import { quoted, sentLength, RULE_MESSAGE, wordsFound, wordTimes } from './rules.js';
import { whatChanged } from './words.js';

const LINES = 900; // letters of what is new on a page, and a third of it of what is gone
const LONG = 1000; // a line of more is a whole page in one, as of a page without line breaks: looked through like any other, but not shown

const lines = (text) => text.split('\n').filter(Boolean);
const cut = (list, most) => {
  const kept = [];
  let left = most;
  for (const line of list) {
    if (left <= 0) { kept.push('…'); break; }
    kept.push(line.length > left ? `${line.slice(0, left)}…`.toWellFormed() : line);
    left -= line.length;
  }
  return kept;
};

/**
 * What a look at a page has for its owner, or null. before: its words at the last look, undefined at the first.
 * Without words every change counts. With words only a line with one of them that is new or changed, or one of them being there more often; at the first look, that one is there already.
 */
export function pageNews({ words = [] }, text, before) {
  if (!text) return { page: 'blank' };
  const has = (line) => wordsFound(words, line).length > 0;
  if (before === undefined) {
    const there = words.length ? lines(text).filter(has) : [];
    return there.length ? { page: 'there', words: wordsFound(words, there.join('\n')), new: cut(there.filter((line) => line.length <= LONG), LINES) } : null;
  }
  const changed = whatChanged(before ?? '', text);
  if (!words.length) return changed.new.length || changed.gone.length ? { page: 'changed', new: cut(changed.new, LINES), gone: cut(changed.gone, LINES / 3) } : null;
  const old = new Set(lines(before ?? ''));
  const fresh = lines(text).filter((line) => !old.has(line) && has(line));
  const hit = words.filter((w) => wordsFound([w], fresh.join('\n')).length || wordTimes(w, text) > wordTimes(w, before ?? ''));
  return hit.length ? { page: 'words', words: hit, new: cut(fresh.filter((line) => line.length <= LONG), LINES) } : null;
}

const TOOLS = { mail: 'Gmail', review: 'GitHub', meeting: 'Google Calendar' };
const named = (words) => words.map((w) => `“${w}”`).join(' and ');
const block = (list) => (list.length ? [quoted(list.join('\n'))] : []);
/** As much of it as fits one message: make(n) is the message with n of its parts. */
function fits(n, make) {
  let k = n;
  while (k > 0 && sentLength(make(k)) > RULE_MESSAGE) k -= 1;
  return make(k);
}

function pageMessage({ page, url: whole, words = [], new: fresh = [], gone = [] }) {
  const url = whole.length > 600 ? `a page on ${new URL(whole).hostname}` : whole;
  if (page === 'broken') return `I couldn't read ${url} the last few times, so I don't know whether it changed. I go on trying.`;
  if (page === 'blank') return `${url} has no words that I can read: a script in the browser puts them there. So I can't watch it. You can cancel this, or name another page.`;
  const all = [...fresh.map((line) => ['new', line]), ...gone.map((line) => ['gone', line])];
  return fits(all.length, (k) => {
    const of = (kind) => all.slice(0, k).filter(([is]) => is === kind).map(([, line]) => line);
    return [page === 'there' ? `${named(words)} is on that page already: ${url}` : page === 'words' ? `${named(words)} is new on that page, or in a line that changed: ${url}` : `That page changed: ${url}`,
      ...(page === 'changed' && of('new').length ? ['New there:'] : []), ...block(of('new')), ...(of('gone').length ? ['Not there any more:', ...block(of('gone'))] : []),
      ...(k < all.length ? ['There is more than fits here.'] : [])].join('\n');
  });
}

const FACTS = {
  mail: ({ from, subject }) => `From: ${from}\nSubject: ${subject}`,
  review: ({ title, by }) => `${title}${by ? `\nby ${by}` : ''}`,
  meeting: ({ title, starts, ends, people }) => [title, `${starts}${ends ? ` to ${ends}` : ''}`, ...(people?.length ? [`With ${people.join(', ')}`] : [])].join('\n'),
};
const SAYS = {
  mail: (n) => (n === 1 ? 'New mail in your Gmail:' : `${n} new mails in your Gmail:`),
  review: (n) => (n === 1 ? 'Somebody asked for your review on GitHub:' : `${n} pull requests wait for your review on GitHub:`),
  meeting: (n) => (n === 1 ? 'A meeting of yours is about to start:' : `${n} meetings of yours are about to start:`),
};
const PULL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;

function toolMessage({ what, stopped, more = 0 }, facts) {
  const tool = TOOLS[what];
  if (stopped) return stopped === 'gone' ? `I don't look for that in ${tool} any more: it was disconnected, connected again or turned off for me, and what you allowed doesn't go on with a new sign-in. Ask me for it again once ${tool} is on for me.`
    : stopped === 'sign_in' ? `I don't look for that in ${tool} any more: it doesn't let archie in. Sign in to it again under Tools on archie's web page, and then ask me for it again.`
      : `I couldn't look in ${tool} the last few times: it didn't answer as it should. I go on trying, and don't know what may have come up meanwhile.`;
  return fits(facts.length, (k) => {
    const left = facts.length - k + more;
    const shown = facts.slice(0, k);
    return [SAYS[what](facts.length + more), ...shown.flatMap((f) => [quoted(FACTS[what](f)), ...(what === 'review' && PULL.test(f.url) ? [f.url] : [])]),
      ...(left ? [`${left} more ${left === 1 ? 'isn\'t' : 'aren\'t'} shown here.`] : [])].join('\n');
  });
}

/** Is this one to be said as it is? What is kept of it with the run says so, and not what the wake is now: a run from before has nothing to be said this way. */
export const isPlain = (event) => !!event?.plain && typeof event.plain === 'object' && (typeof event.plain.page === 'string' || Object.hasOwn(TOOLS, event.plain.what));
/** The message. What was found, on a page or in a tool, is in event.news, which the database drops as the run ends. */
export const plainMessage = ({ plain, news }) => (plain.page ? pageMessage({ ...plain, ...news }) : toolMessage(plain, news?.facts ?? []));
/** What stays of it in the bot's own conversation with its owner: nothing of what others wrote. */
export const plainKept = ({ plain }) => `I told you ${plain.page ? `about the page ${plain.url}` : `what came up in your ${TOOLS[plain.what]}`}, as you asked me to. What was in it isn't kept here.`;
