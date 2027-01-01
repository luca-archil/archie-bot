// A fake Slack for tests and local tries: signs what it "sends" like the real one, and keeps what is posted.
// Its rules come from Slack's docs. It hasn't been compared with a real workspace.
import { createHmac, randomBytes } from 'node:crypto';

/**
 * allowed: who archie may hear and answer, for createSlack({ ...fake }). Unless `strangers`, whoever the fake makes
 * something for is added to it, as if they were on the list; admit() adds others.
 */
export function createFakeSlack({ scopes = ['channels:history', 'chat:write', 'chat:write.customize', 'emoji:read', 'files:read', 'groups:history', 'im:history', 'im:write', 'mpim:history', 'reactions:write', 'users:read'], allowed = [], strangers = false, appId = 'A1', teamId = 'T1', botUserId = 'UBOT', signingSecret = randomBytes(16).toString('hex'), botToken = `xoxb-${randomBytes(12).toString('hex')}` } = {}) {
  const answers = new Map(); // address -> the message it is for
  const messages = []; // { channel, ts, thread, text, only?, blocks?, edits }
  const calls = [];
  let n = 0;
  let busy = 0;
  const ts = () => `1700000000.${String(++n).padStart(6, '0')}`;
  const unescape = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  const sign = (body, type, at = Math.floor(Date.now() / 1000)) => ({
    method: 'POST', body, headers: { 'content-type': type, 'x-slack-request-timestamp': String(at),
      'x-slack-signature': `v0=${createHmac('sha256', signingSecret).update(`v0:${at}:${body}`).digest('hex')}` } });
  const admit = (...users) => { for (const u of users) if (u && !allowed.includes(`slack:${u}`)) allowed.push(`slack:${u}`); };
  const known = (user) => { if (!strangers) admit(user); };
  const slack = {
    scopes, // granted to the install; sent back in x-oauth-scopes, and a customized post without chat:write.customize is refused
    admit,
    appId, teamId, allowed, signingSecret, botToken, messages, calls, sign, ts,
    /** Texts posted in a channel (or a person's DM, "D<user>"), as they read now. */
    texts: (channel, thread) => messages.filter((m) => m.channel === channel && (!thread || m.thread === thread)).map((m) => unescape(m.text)),
    /** The next `times` calls are told to slow down. */
    slowDown(times) { busy = times; },
    /** assistant.threads.setStatus works only when this is true; every status set, cleared ones too: { channel, thread, status }. */
    statusShown: false,
    /** What Slack answers when it is not shown: for example invalid_thread_ts, or method_not_supported_for_channel_type. */
    statusError: 'not_allowed_token_type',
    statuses: [],
    reactions: [], // { channel, ts, name }
    /** What people said in channels, for conversations.history and .replies: { channel, ts, thread_ts?, user?, bot_id?, username?, subtype?, text }. */
    said: [],
    /** What conversations.info says of a channel besides the usual: { C2: { is_mpim: true } }. */
    rooms: {},
    /** Who is in which channel, for users.conversations: { C1: ['UBOT', 'U7'] }; what else Slack says of it is in rooms. */
    members: {},
    /** Messages planned in Slack, for chat.scheduledMessages.list: { id, channel_id }. One with stuck: true can't be taken back. listedAs: the id as the list has it, when that is another. */
    planned: [],
    /** People's display names, for users.info: { U7: 'Dana' }; anyone else has none. */
    names: {},
    /** More for the answer of conversations.replies, like a cursor. */
    threadEnd: {},
    /** What files.info says of a file, and what is in it: { F1: { id: 'F1', …, bytes } }. */
    files: {},
    /** A file as an event and conversations.history carry it. more: other things Slack says of it, or bytes. */
    file(name, bytes, mimetype = 'image/png', more) {
      const id = `F${randomBytes(5).toString('hex').toUpperCase()}`;
      slack.files[id] = { id, name, title: name, mimetype, size: bytes.length, mode: 'hosted', is_external: false, url_private: `https://files.slack.com/files-pri/T1-${id}/x`, url_private_download: `https://files.slack.com/files-pri/T1-${id}/download/x`, bytes, ...more };
      return { ...slack.files[id], bytes: undefined };
    },
    /** Every download: { url, authorization }. */
    downloads: [],
    /** Other bots' user ids, for users.info. */
    bots: [],
    event(event, more) {
      const e = { ts: ts(), team: teamId, ...event };
      // A person's message in a channel is there to be read back, as in Slack. One of a direct message only if it has files.
      if (typeof e.channel === 'string' && (!e.channel.startsWith('D') || e.files) && e.user && typeof e.text === 'string') slack.said.push({ channel: e.channel, ts: e.ts, ...(e.thread_ts ? { thread_ts: e.thread_ts } : {}), user: e.user, text: e.text, ...(e.files ? { files: e.files, subtype: 'file_share' } : {}) });
      return sign(JSON.stringify({ type: 'event_callback', api_app_id: appId, team_id: teamId, event_id: `Ev${randomBytes(6).toString('hex')}`,
        authorizations: [{ team_id: teamId, user_id: botUserId, is_bot: true }], event: e, ...more }), 'application/json');
    },
    dmFrom: (user, text, more) => (known(user), slack.event({ type: 'message', channel_type: 'im', channel: `D${user}`, user, text, ...more })),
    mention: (user, text, more) => (known(user), slack.event({ type: 'app_mention', channel: 'C1', user, text: `<@${botUserId}> ${text}`, ...more })),
    /** Ids that open a form, once each; and the forms that were opened. */
    triggers: new Set(), views: [],
    trigger() { const id = randomBytes(6).toString('hex'); slack.triggers.add(id); return id; },
    /** Sends a form with these words in it; a field that isn't given is sent as it was. */
    submit: (user, view, values = {}, more) => sign(new URLSearchParams({ payload: JSON.stringify({ type: 'view_submission', api_app_id: appId, team: { id: teamId }, user: { id: user, team_id: teamId },
      view: { id: view.id, callback_id: view.callback_id, blocks: view.blocks, state: { values: Object.fromEntries(view.blocks.filter((b) => b.type === 'input').map((b) => [b.block_id, { text: b.element.type === 'multi_static_select'
        ? { type: 'multi_static_select', selected_options: values[b.block_id]?.split(' ').filter(Boolean).map((value) => ({ value })) ?? b.element.initial_options ?? [] }
        : b.element.type === 'static_select' ? { type: 'static_select', selected_option: values[b.block_id] || b.element.initial_option ? { value: values[b.block_id] ?? b.element.initial_option.value } : null }
        : { type: 'plain_text_input', value: (values[b.block_id] ?? b.element.initial_value) || null } }])) } }, ...more }) }).toString(), 'application/x-www-form-urlencoded'),
    /** `channel`: where it was typed; archie's direct message with them unless said. */
    command: (user, text, channel = `D${user}`) => (known(user), sign(new URLSearchParams({ api_app_id: appId, team_id: teamId, command: '/archie', user_id: user, channel_id: channel, text, trigger_id: slack.trigger() }).toString(), 'application/x-www-form-urlencoded')),
    /** A press of a button. `card`: a message in `messages`. */
    press: (user, action, card, more) => (known(user), sign(new URLSearchParams({ payload: JSON.stringify({ type: 'block_actions', api_app_id: appId, team: { id: teamId }, user: { id: user, team_id: teamId },
      trigger_id: slack.trigger(), container: { type: 'message', channel_id: card.channel, message_ts: card.ts, ...(card.thread ? { thread_ts: card.thread } : {}), ...(card.only ? { is_ephemeral: true } : {}) },
      ...(card.only ? { response_url: slack.answerAt(card) } : {}),
      actions: [{ type: 'button', action_id: action, action_ts: (Date.now() / 1000).toFixed(6) }], ...more }) }).toString(), 'application/x-www-form-urlencoded')),
    /** Where a press on a message that one person sees alone can be answered. gone: it takes nothing any more. */
    answerAt(card) { const url = `https://hooks.slack.com/actions/${teamId}/${answers.size + 1}/x`; answers.set(url, card); return url; },
    gone: false,
    async fetch(url, init) {
      if (answers.has(url)) {
        if (init.headers.authorization || slack.gone) return new Response('expired_url', { status: 404 });
        const m = answers.get(url);
        const body = JSON.parse(init.body);
        if (!body.replace_original) messages.push({ channel: m.channel, ts: ts(), thread: m.thread, text: body.text, edits: [], only: m.only });
        else { m.edits.push(body.text); m.text = body.text; m.blocks = body.blocks; }
        return new Response('ok');
      }
      if (url.startsWith('https://files.slack.com/')) {
        slack.downloads.push({ url, authorization: init.headers.authorization ?? null });
        const f = Object.values(slack.files).find((x) => x.url_private_download === url);
        // Whoever may not have it is sent to a page to sign in.
        if (!f || init.headers.authorization !== `Bearer ${botToken}` || !slack.scopes.includes('files:read')) return new Response('<html>Sign in</html>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
        return new Response(f.bytes, { status: 200, headers: { 'content-type': f.mimetype } });
      }
      const method = url.replace('https://slack.com/api/', '');
      // JSON, or a form for the methods Slack takes only that way (whatever headers a stand-in passes on).
      const raw = String(init.body ?? '');
      const body = raw.trimStart().startsWith('{') ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw));
      calls.push([method, body]);
      const answer = (x, status = 200, headers = {}) => new Response(JSON.stringify(x), { status, headers: { 'x-oauth-scopes': slack.scopes.join(','), ...headers } });
      if (init.headers.authorization !== `Bearer ${botToken}`) return answer({ ok: false, error: 'invalid_auth' });
      if (busy > 0) { busy--; return answer({ ok: false, error: 'ratelimited' }, 429, { 'retry-after': '0' }); }
      if (method === 'views.open') {
        if (!slack.triggers.delete(body.trigger_id)) return answer({ ok: false, error: 'expired_trigger_id' });
        const wrong = body.view.title.text.length > 24 || body.view.blocks.some((b) => b.type === 'input' && (b.element.initial_value?.length ?? 0) > b.element.max_length);
        if (wrong) return answer({ ok: false, error: 'invalid_arguments' });
        slack.views.push({ id: `V${randomBytes(5).toString('hex').toUpperCase()}`, ...body.view });
        return answer({ ok: true, view: slack.views.at(-1) });
      }
      if (method === 'auth.test') return answer({ ok: true, team_id: teamId, user_id: botUserId });
      if (method === 'assistant.threads.setStatus') {
        // Whether Slack shows it for an app that isn't an agent app is not known: off unless a test turns it on.
        if (!slack.statusShown) return answer({ ok: false, error: slack.statusError });
        slack.statuses.push({ channel: body.channel_id, thread: body.thread_ts, status: body.status });
        return answer({ ok: true });
      }
      if (method === 'conversations.history' || method === 'conversations.replies') {
        // Like Slack: public channels need channels:history, private ones groups:history; newest first for history.
        const needed = { G: 'groups:history', D: 'im:history' }[body.channel?.[0]] ?? 'channels:history';
        if (!slack.scopes.includes(needed)) return answer({ ok: false, error: 'missing_scope', needed, provided: slack.scopes.join(',') });
        const before = (m) => !body.latest || (body.inclusive === 'true' ? m.ts <= body.latest : m.ts < body.latest);
        const limit = Number(body.limit) || 100;
        if (method === 'conversations.history') {
          const top = slack.said.filter((m) => m.channel === body.channel && (!m.thread_ts || m.thread_ts === m.ts) && before(m)).sort((a, b) => (a.ts < b.ts ? 1 : -1));
          return answer({ ok: true, messages: top.slice(0, limit).map((m) => { const by = slack.said.filter((r) => r.channel === m.channel && r.thread_ts === m.ts && r.ts !== m.ts).map((r) => r.user); return by.length ? { ...m, thread_ts: m.ts, reply_users: [...new Set(by)] } : m; }) });
        }
        const thread = slack.said.filter((m) => m.channel === body.channel && (m.ts === body.ts || m.thread_ts === body.ts) && before(m)).sort((a, b) => (a.ts < b.ts ? -1 : 1));
        if (!thread.length) return answer({ ok: false, error: 'thread_not_found' });
        return answer({ ok: true, messages: thread.slice(0, limit), has_more: thread.length > limit, ...slack.threadEnd });
      }
      if (method === 'chat.getPermalink') return answer({ ok: true, channel: body.channel, permalink: `https://acme.slack.com/archives/${body.channel}/p${String(body.message_ts).replace('.', '')}` });
      if (method === 'conversations.info') {
        const needed = body.channel?.startsWith('G') ? 'groups:read' : 'channels:read';
        if (!slack.scopes.includes(needed)) return answer({ ok: false, error: 'missing_scope', needed, provided: slack.scopes.join(',') });
        return answer({ ok: true, channel: { id: body.channel, is_channel: true, is_group: false, is_im: false, is_mpim: false, is_ext_shared: false, is_pending_ext_shared: false, ...slack.rooms[body.channel] } });
      }
      if (method === 'users.conversations') {
        const out = [];
        for (const type of body.types.split(',')) {
          const needed = type === 'private_channel' ? 'groups:read' : 'channels:read';
          if (!slack.scopes.includes(needed)) return answer({ ok: false, error: 'missing_scope', needed, provided: slack.scopes.join(',') });
          for (const [id, who] of Object.entries(slack.members)) {
            const c = { id, name: id.toLowerCase(), is_channel: true, is_private: false, is_im: false, is_mpim: false, is_ext_shared: false, is_pending_ext_shared: false, ...slack.rooms[id] };
            // Somebody else's private channels are only shown where the bot is in them too.
            if (c.is_private === (type === 'private_channel') && who.includes(body.user ?? botUserId) && (!c.is_private || who.includes(botUserId))) out.push(c);
          }
        }
        const from = Number(body.cursor) || 0;
        const limit = slack.listed ?? (Number(body.limit) || 100);
        return answer({ ok: true, channels: out.slice(from, from + limit), response_metadata: { next_cursor: out.length > from + limit ? String(from + limit) : '' } });
      }
      if (method === 'chat.scheduledMessages.list') {
        const from = Number(body.cursor ?? 0);
        const to = from + Number(body.limit ?? 100);
        return answer({ ok: true, scheduled_messages: slack.planned.slice(from, to).map(({ id, channel_id, listedAs = id }) => ({ id: listedAs, channel_id, post_at: 1900000000, text: 'hi' })), response_metadata: { next_cursor: to < slack.planned.length ? String(to) : '' } });
      }
      if (method === 'chat.deleteScheduledMessage') {
        const i = slack.planned.findIndex((m) => m.id === body.scheduled_message_id && m.channel_id === body.channel && !m.stuck);
        if (i < 0) return answer({ ok: false, error: 'invalid_scheduled_message_id' });
        slack.planned.splice(i, 1);
        return answer({ ok: true });
      }
      if (method === 'users.info') {
        if (!slack.scopes.includes('users:read')) return answer({ ok: false, error: 'missing_scope', needed: 'users:read', provided: slack.scopes.join(',') });
        const name = slack.names[body.user];
        return answer({ ok: true, user: { id: body.user, is_bot: body.user === botUserId || slack.bots.includes(body.user), name: name?.toLowerCase() ?? '', profile: name ? { display_name: name, real_name: name } : {} } });
      }
      if (method === 'files.info') {
        if (!slack.scopes.includes('files:read')) return answer({ ok: false, error: 'missing_scope', needed: 'files:read', provided: slack.scopes.join(',') });
        const f = { ...slack.files[body.file], bytes: undefined };
        return answer(f.id ? { ok: true, file: f } : { ok: false, error: 'file_not_found' });
      }
      if (method === 'conversations.open') return answer({ ok: true, channel: { id: `D${body.users}` } });
      if (method === 'chat.postMessage' || method === 'chat.postEphemeral') {
        if ((body.username || body.icon_emoji || body.icon_url) && !slack.scopes.includes('chat:write.customize')) {
          return answer({ ok: false, error: 'missing_scope', needed: 'chat:write.customize', provided: slack.scopes.join(',') });
        }
        const m = { channel: body.channel, ts: ts(), thread: body.thread_ts ?? null, text: body.text, edits: [], ...(body.user ? { only: body.user } : {}), ...(body.blocks ? { blocks: body.blocks } : {}), ...(body.username ? { from: body.username, icon: body.icon_emoji, iconUrl: body.icon_url, icon_url: body.icon_url } : {}) };
        messages.push(m);
        if (method === 'chat.postMessage' && !m.channel.startsWith('D')) slack.said.push({ channel: m.channel, ts: m.ts, ...(m.thread ? { thread_ts: m.thread } : {}), user: botUserId, app_id: appId, bot_id: 'BARCHIE', username: m.from ?? 'archie', text: m.text, ...(m.blocks ? { blocks: m.blocks } : {}) });
        return answer({ ok: true, ts: m.ts });
      }
      if (method === 'emoji.list') {
        if (!slack.scopes.includes('emoji:read')) return answer({ ok: false, error: 'missing_scope', needed: 'emoji:read', provided: slack.scopes.join(',') });
        return answer({ ok: true, emoji: slack.emoji ?? {} });
      }
      if (method === 'reactions.add') {
        if (!slack.scopes.includes('reactions:write')) return answer({ ok: false, error: 'missing_scope', needed: 'reactions:write', provided: slack.scopes.join(',') });
        if (!/^[a-z0-9_+-]+$/.test(body.name ?? '')) return answer({ ok: false, error: 'invalid_name' });
        slack.reactions.push({ channel: body.channel, ts: body.timestamp, name: body.name });
        return answer({ ok: true });
      }
      if (method === 'chat.update') {
        const m = messages.find((x) => x.channel === body.channel && x.ts === body.ts);
        if (!m) return answer({ ok: false, error: 'message_not_found' });
        m.edits.push(body.text);
        m.text = body.text;
        if (body.blocks) m.blocks = body.blocks;
        return answer({ ok: true, ts: m.ts });
      }
      return answer({ ok: false, error: 'unknown_method' });
    },
  };
  return slack;
}
