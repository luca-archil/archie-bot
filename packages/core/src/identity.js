/**
 * Who a message is from, when it isn't archie itself: one of the person's bots. A surface that can show it posts the
 * message under that name and icon; one that can't posts it as archie. Later a bot may have its own app instead.
 * @typedef {object} BotIdentity
 * @property {string} name   the bot's name
 * @property {string} icon   an emoji's short name, like owl
 */

/** Emoji that every Slack workspace has, and Discord too. */
const ICONS = ['robot_face', 'owl', 'fox_face', 'octopus', 'turtle', 'penguin', 'whale', 'bee', 'hedgehog', 'koala',
  'panda_face', 'frog', 'tiger', 'unicorn_face', 'crab', 'dolphin', 'bear', 'rabbit', 'mouse', 'chicken'];

/** An emoji short name as a bot's icon may be. */
export const ICON = /^[a-z0-9_+-]{1,40}$/;

/** A bot's icon until one is chosen: always the same for the same name. */
export function defaultIcon(name) {
  let h = 0;
  for (const c of String(name)) h = (h * 31 + c.codePointAt(0)) >>> 0;
  return ICONS[h % ICONS.length];
}

/** @returns {BotIdentity} */
export const botIdentity = ({ name, icon }) => ({ name, icon: icon && ICON.test(icon) ? icon : defaultIcon(name) });
