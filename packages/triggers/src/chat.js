import { createTriggerStore, TriggerError } from './store.js';

const addHelp = {
  schedule: 'add <bot> daily 09:00 | <prompt>',
  task: 'add <bot> 2027-01-15T09:00-08:00 | <prompt>',
  watch: 'add <bot> <https://page> [minutes] | [prompt]',
};

function addInput(kind, text) {
  const split = text.indexOf(' | ');
  const first = (split < 0 ? text : text.slice(0, split)).trim();
  const prompt = split < 0 ? '' : text.slice(split + 3).trim();
  if (kind === 'schedule') return { when: first, prompt };
  if (kind === 'task') return { due: first, prompt };
  const [url, interval, extra] = first.split(/\s+/);
  if (extra) throw new TriggerError('Give a public HTTPS page URL and, optionally, a check interval in minutes.');
  return { url, intervalMinutes: interval === undefined ? undefined : Number(interval), prompt };
}

function summary(trigger) {
  const description = trigger.kind === 'schedule' ? trigger.spec.when
    : trigger.kind === 'task' ? trigger.spec.due : `every ${trigger.spec.intervalMinutes} min`;
  const state = trigger.enabled ? `next ${new Date(trigger.nextRunAt).toISOString()}`
    : trigger.kind === 'task' && !trigger.nextRunAt ? 'done' : 'paused';
  return `${trigger.botName} · ${description}${trigger.spec.to ? ' · in a channel' : ''} · ${state} · ${trigger.id}`;
}

export function triggerCommand(kind) {
  const label = kind[0].toUpperCase() + kind.slice(1);
  const help = [
    `/archie ${kind} ${addHelp[kind]}`,
    `/archie ${kind} list [bot]`,
    `/archie ${kind} <pause|resume|delete> <id>`,
  ].join('\n');

  return {
    name: kind,
    help,
    async run({ user, args, bots, db, requestId }) {
      const text = (args ?? '').trim();
      const [, action = '', nameOrId = '', rest = ''] = /^(\S+)(?:\s+(\S+))?(?:\s+([\s\S]*))?$/.exec(text) ?? [];
      const store = createTriggerStore(db);
      const userId = user.id;
      const reply = (answer) => ({ answer });
      try {
        if (action === 'add' || action === 'list') {
          if ((action === 'add' && (!nameOrId || !rest)) || (action === 'list' && rest)) return reply(help);
          let bot;
          if (nameOrId) {
            bot = bots.find(({ name }) => name === nameOrId.toLowerCase());
            if (!bot) return reply('You have no bot by that name.');
          }
          if (action === 'list') {
            const triggers = await store.list(userId, kind, bot?.id);
            return reply(triggers.map(summary).join('\n') || `You have no ${kind === 'watch' ? 'watches' : `${kind}s`}.`);
          }
          const made = await store.create(userId, bot.id, kind, addInput(kind, rest), { requestId });
          return reply(made ? `${label} added. Its ID is ${made.id}.` : 'You have no bot by that name.');
        }
        if (nameOrId && !rest) {
          if (action === 'pause') return reply(await store.pause(userId, kind, nameOrId, { requestId }) ? `${label} paused.` : `${label} not found.`);
          if (action === 'resume') return reply(await store.resume(userId, kind, nameOrId, { requestId }) ? `${label} resumed.` : `${label} not found.`);
          if (action === 'delete') return reply(await store.remove(userId, kind, nameOrId, { requestId }) ? `${label} deleted.` : `${label} not found.`);
        }
        return reply(help);
      } catch (err) {
        if (!(err instanceof TriggerError)) throw err;
        return reply(err.message);
      }
    },
  };
}
