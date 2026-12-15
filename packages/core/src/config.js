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
  const port = Number(str('PORT') ?? 8080);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`PORT must be an integer 0-65535, got ${env.PORT}`);
  }
  const config = {
    databaseUrl: str('DATABASE_URL') ?? DEFAULT_DATABASE_URL,
    gateway: { port },
    archil: { region: str('ARCHIL_REGION') },
    slack: { appId: str('SLACK_APP_ID') },
    discord: { appId: str('DISCORD_APP_ID') },
    runtime: { model: str('ARCHIE_MODEL') ?? 'claude-opus-5-5', effort: effort(str('ARCHIE_EFFORT')) },
  };
  return Object.freeze({ ...config, missing: missingInputs(config) });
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
  if (!config.slack.appId) out.push('SLACK_APP_ID');
  if (!config.discord.appId) out.push('DISCORD_APP_ID');
  return out;
}
