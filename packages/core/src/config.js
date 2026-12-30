// Config from the environment. Inputs that are still undecided (Archil account/region,
// Slack/Discord apps, billing) are optional and reported by `missing`, so services start
// without them and fail only at the feature that needs them.
// Secrets are not kept here: in deployed environments they are injected at egress. Only whether
// ARCHIL_API_KEY is set is looked at, never its value.

const DEFAULT_DATABASE_URL = 'postgres://archie:archie@localhost:5432/archie';

/**
 * @param {Record<string, string|undefined>} [env]
 */
export function loadConfig(env = process.env) {
  const str = (k) => (env[k] && env[k].trim()) || null;
  const portOf = (k, fallback) => {
    const port = Number(str(k) ?? fallback);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`${k} must be an integer 0-65535, got ${env[k]}`);
    return port;
  };
  const config = {
    databaseUrl: str('DATABASE_URL') ?? DEFAULT_DATABASE_URL,
    // The address gateway and web listen on. Unset: all of them.
    host: str('ARCHIE_HOST') ?? undefined,
    gateway: { port: portOf('PORT', 8080) },
    web: { port: portOf('ARCHIE_WEB_PORT', 8081), origin: origin(str('ARCHIE_WEB_URL')) },
    archil: {
      region: str('ARCHIL_REGION'),
      imageId: str('ARCHIE_SANDBOX_IMAGE_ID'),
      // The image that passed step 4's hard gate. Claude sign-in stays off unless it is the one in use.
      gatePassedImageId: str('ARCHIE_GATE_PASSED_IMAGE_ID'),
      hasKey: !!str('ARCHIL_API_KEY'),
      // People's machines running at once. The account has one limit for everything on it.
      maxMachines: wholeNumber('ARCHIE_MAX_MACHINES', str('ARCHIE_MAX_MACHINES'), 5),
    },
    slack: { appId: str('SLACK_APP_ID'), teamId: str('SLACK_TEAM_ID'), clientId: str('SLACK_CLIENT_ID') },
    discord: { appId: str('DISCORD_APP_ID'), publicKey: str('DISCORD_PUBLIC_KEY') },
    // Who may use this archie. Nobody listed: nobody gets in.
    allowed: people(str('ARCHIE_ALLOWED_PEOPLE')),
    watchPeople: str('ARCHIE_WATCH_PEOPLE') === 'all' ? null : people(str('ARCHIE_WATCH_PEOPLE'), 'ARCHIE_WATCH_PEOPLE'),
    // Who of them may connect their own tools. No 'all': a tool that repeats the key it was sent shows it to the bot.
    toolsPeople: people(str('ARCHIE_TOOLS_PEOPLE'), 'ARCHIE_TOOLS_PEOPLE'),
    // Set by the launcher (deploy/release.js) when who may use archie is in the database: then the lists above count for nothing,
    // but for ARCHIE_WATCH_PEOPLE, which can only leave people out.
    peopleInDatabase: inDatabase(str('ARCHIE_PEOPLE_LIST')),
    // Whether saved facts are written to people's profile disks, and suggestion cards sent. Off unless 'on': the write
    // still trusts the machine's clock (pre-live row 17), so it stays off until that check lands.
    profileWrites: onOff('ARCHIE_PROFILE_WRITES', str('ARCHIE_PROFILE_WRITES')),
    // Whether the owner can sign in on the web page with Slack or Discord without a link, and stays signed in. Everyone else needs a link either way.
    ownerSignIn: onOff('ARCHIE_SIGN_IN', str('ARCHIE_SIGN_IN')),
    // Whether the owner can chat with their bots on the web page. Needs the list of people in the database, which says who that is.
    pageChat: onOff('ARCHIE_PAGE_CHAT', str('ARCHIE_PAGE_CHAT')),
    // Whether a bot can have a private link that wakes it when another service posts to it. While it is off every such link is closed.
    hooks: onOff('ARCHIE_HOOKS', str('ARCHIE_HOOKS')),
    // Whether a bot can wake on new mail, a review somebody asks for, or a meeting, which archie looks for itself in the owner's tools. Needs the relay (ARCHIE_RELAY=on).
    events: onOff('ARCHIE_EVENTS', str('ARCHIE_EVENTS')),
    runtime: { model: str('ARCHIE_MODEL') ?? 'claude-opus-5-5', effort: effort(str('ARCHIE_EFFORT')) },
  };
  const { archil } = config;
  // Bots may run: there is a key and an image, and the image is the one that passed the gate.
  archil.ready = !!(archil.hasKey && archil.region && archil.imageId && archil.imageId === archil.gatePassedImageId);
  return Object.freeze({ ...config, missing: missingInputs(config) });
}

/** The public origin of archie web: https, or http on this machine. No path, so cookies and redirects can't differ. */
function origin(value) {
  if (value === null) return null;
  const url = URL.canParse(value) ? new URL(value) : null;
  const local = url?.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
  if (!url || (url.protocol !== 'https:' && !local) || url.pathname !== '/' || url.search || url.hash || url.username) {
    throw new Error('ARCHIE_WEB_URL must be an https origin without a path, like https://archie.example.com');
  }
  return url.origin;
}

function wholeNumber(name, value, fallback) {
  if (value === null) return fallback;
  if (!/^[1-9]\d{0,3}$/.test(value)) throw new Error(`${name} must be a whole number from 1 to 9999, got ${value}`);
  return Number(value);
}

function onOff(name, value) {
  if (value === null || value === 'off') return false;
  if (value === 'on') return true;
  throw new Error(`${name} must be on or off, got ${value}`);
}

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
function effort(value) {
  if (value === null) return 'medium';
  if (!EFFORTS.includes(value)) throw new Error(`ARCHIE_EFFORT must be one of ${EFFORTS.join(', ')}, got ${value}`);
  return value;
}

function inDatabase(value) {
  if (value === null) return false;
  if (value === 'database') return true;
  throw new Error('ARCHIE_PEOPLE_LIST must be database, or not set');
}

const PERSON = /^(slack:[UW][A-Z0-9]{1,30}|discord:[0-9]{5,20})$/;
function people(value, name = 'ARCHIE_ALLOWED_PEOPLE') {
  const list = (value ?? '').split(/[\s,]+/).filter(Boolean);
  if (!list.every((p) => PERSON.test(p))) {
    throw new Error(`${name} must list people as slack:U0123ABC or discord:123456789, separated by commas`);
  }
  return Object.freeze(list);
}

/**
 * Whoever asks awaits the answer: it may also come from the database (createPeople() in packages/db).
 * The check for who may use this archie: `allowed({ surface, externalUserId })`. With no list, nobody may.
 * @param {readonly string[]} [list] from `config.allowed`
 */
export function allowList(list = []) {
  const set = new Set(list);
  return ({ surface, externalUserId }) => set.has(`${surface}:${externalUserId}`);
}

/**
 * The three questions a program asks. With people (createPeople() in packages/db) the answers come from the database, without it from the settings.
 * @param {{ allowed: readonly string[], toolsPeople: readonly string[], watchPeople: readonly string[]|null }} config
 * @param {{ allowed: Function, toolsAllowed: Function }|null} people
 */
export function accessChecks(config, people = null) {
  const watch = config.watchPeople && allowList(config.watchPeople);
  if (!people) return { allowed: allowList(config.allowed), toolsAllowed: allowList(config.toolsPeople), watchAllowed: watch ?? allowList(config.allowed) };
  // Off: nobody may use the page as a chat, also an owner who once did.
  const [allowed, toolsAllowed] = [people.allowed, people.toolsAllowed].map((may) => (config.pageChat ? may : async (who, tx) => who?.surface !== 'web' && may(who, tx)));
  return { allowed, toolsAllowed, watchAllowed: watch ? async (who, tx) => watch(who) && await allowed(who, tx) : allowed };
}

/** The first of these people who fits `at` and passes the check, asked one by one. */
export async function firstAllowed(people, at, allowed) {
  for (const who of people) if (at(who) && await allowed(who)) return who;
  return undefined;
}

/** All of these people who pass the check. Not list.filter(allowed): an answer still on its way counts as yes there. */
export async function allAllowed(people, allowed) {
  const out = [];
  for (const who of people) if (await allowed(who)) out.push(who);
  return out;
}

function missingInputs(config) {
  const out = [];
  if (!config.archil.hasKey) out.push('ARCHIL_API_KEY');
  if (!config.archil.region) out.push('ARCHIL_REGION');
  if (!config.archil.imageId) out.push('ARCHIE_SANDBOX_IMAGE_ID');
  if (!config.web.origin) out.push('ARCHIE_WEB_URL');
  if (!config.slack.appId) out.push('SLACK_APP_ID');
  if (!config.slack.teamId) out.push('SLACK_TEAM_ID');
  if (!config.slack.clientId) out.push('SLACK_CLIENT_ID');
  if (!config.discord.appId) out.push('DISCORD_APP_ID');
  if (!config.discord.publicKey) out.push('DISCORD_PUBLIC_KEY');
  if (!config.allowed.length && !config.peopleInDatabase) out.push('ARCHIE_ALLOWED_PEOPLE');
  return out;
}
