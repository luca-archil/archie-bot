// What every kind of wake is held to.
export class TriggerError extends Error {}

export function promptOf(value, optional = false) {
  const prompt = typeof value === 'string' ? value.trim() : '';
  if ((!prompt && !optional) || prompt.length > 4000 || prompt.includes('\0')) {
    throw new TriggerError('Give the bot a prompt of up to 4,000 characters.');
  }
  return prompt;
}

/** For what archie tells its owner by itself, in the same words each time and without Claude (plain-news.js). There is nothing for the bot to do then. */
export function plainly(tell, prompt) {
  if (tell === undefined || tell === false) return {};
  if (tell !== true || promptOf(prompt, true)) throw new TriggerError('Either I tell you in fixed words, or say what I am to do with it.');
  return { do: 'message' };
}
