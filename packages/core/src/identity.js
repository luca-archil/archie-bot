/**
 * Who a message is from, when it isn't archie itself: one of the person's bots. A surface that can show it posts the
 * message under that name and icon; one that can't posts it as archie. Later a bot may have its own app instead.
 * @typedef {object} BotIdentity
 * @property {string} name   the bot's name
 * @property {string} icon   an emoji's short name, like owl
 * @property {string} [avatarUrl]  the address of its picture, when it has one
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

/**
 * The name a surface shows for a bot: always behind archie's own prefix, so a bot called slackbot, archie or a
 * colleague's name can't pass for Slack, archie itself or a person. At most 80 characters (Slack's limit).
 */
export const SENDER_PREFIX = 'archie · ';
export const senderName = (identity) => `${SENDER_PREFIX}${String(identity?.name ?? '')}`.slice(0, 80);

/**
 * @returns {BotIdentity}
 * displayName: the name its owner chose to show, if any (then `shown`, so a surface that can't show a name on its own puts it in
 * the text). avatarId: the id of its picture, which is served at <origin>/avatar/<id>.png; with origin, it comes as avatarUrl.
 */
export const botIdentity = ({ name, displayName, icon, avatarId }, origin) => ({
  name: displayName || name, icon: icon && ICON.test(icon) ? icon : defaultIcon(name),
  ...(displayName ? { shown: true } : {}),
  ...(avatarId && origin ? { avatarUrl: `${origin}/avatar/${avatarId}.png` } : {}),
});
