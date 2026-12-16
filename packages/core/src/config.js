// Config from the environment. Inputs that are still undecided (Archil account/region,
// Slack/Discord apps, billing) are optional and reported by `missing`, so services start
// without them and fail only at the feature that needs them.
// Secrets are not read here: in deployed environments they are injected at egress.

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
    },
    slack: { appId: str('SLACK_APP_ID'), teamId: str('SLACK_TEAM_ID'), clientId: str('SLACK_CLIENT_ID') },
    discord: { appId: str('DISCORD_APP_ID') },
    runtime: { model: str('ARCHIE_MODEL') ?? 'claude-opus-5-5', effort: effort(str('ARCHIE_EFFORT')) },
  };
  const { archil } = config;
  // Bots may run: there is an image, and it is the one that passed the gate.
  archil.ready = !!(archil.region && archil.imageId && archil.imageId === archil.gatePassedImageId);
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

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
function effort(value) {
  if (value === null) return 'medium';
  if (!EFFORTS.includes(value)) throw new Error(`ARCHIE_EFFORT must be one of ${EFFORTS.join(', ')}, got ${value}`);
  return value;
}

function missingInputs(config) {
  const out = [];
  if (!config.archil.region) out.push('ARCHIL_REGION');
  if (!config.archil.imageId) out.push('ARCHIE_SANDBOX_IMAGE_ID');
  if (!config.web.origin) out.push('ARCHIE_WEB_URL');
  if (!config.slack.appId) out.push('SLACK_APP_ID');
  if (!config.slack.teamId) out.push('SLACK_TEAM_ID');
  if (!config.slack.clientId) out.push('SLACK_CLIENT_ID');
  if (!config.discord.appId) out.push('DISCORD_APP_ID');
  return out;
}
