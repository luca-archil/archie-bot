// What every kind of wake is held to.
export class TriggerError extends Error {}

export function promptOf(value, optional = false) {
  const prompt = typeof value === 'string' ? value.trim() : '';
  if ((!prompt && !optional) || prompt.length > 4000 || prompt.includes('\0')) {
    throw new TriggerError('Give the bot a prompt of up to 4,000 characters.');
  }
  return prompt;
}
