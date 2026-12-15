import { loadConfig } from '@archie/core';
import { connect } from '@archie/db';
import { createArchilApi, createPgLocks, createPgStore, createProvisioner } from '@archie/provision';
import { createOAuth } from './oauth.js';
import { claudeKeyFrom, createOnboarding } from './onboarding.js';
import { createWeb } from './server.js';
import { openVault } from './vault.js';

const config = loadConfig();
const { env } = process;
const log = (event, fields = {}) => console.log(['web:', event, ...Object.entries(fields).map(([k, v]) => `${k}=${v}`)].join(' '));
const origin = config.web.origin ?? `http://localhost:${config.web.port}`;
const db = await connect(config.databaseUrl);
// Secrets are read here and nowhere else in this app. Each one that is unset turns off only what needs it.
const vault = env.ARCHIE_VAULT_KEY && env.ARCHIE_VAULT_FILE ? openVault({ file: env.ARCHIE_VAULT_FILE, key: env.ARCHIE_VAULT_KEY }) : null;
const { region, imageId, gatePassedImageId } = config.archil;
const provisioner = env.ARCHIL_API_KEY && region && imageId
  ? createProvisioner({ api: await createArchilApi({ region }), store: createPgStore(db), locks: createPgLocks(db), imageId, approvedImageId: gatePassedImageId, claudeKey: claudeKeyFrom({ db, vault }) }) : null;

const server = createWeb({
  db, origin, log,
  oauth: createOAuth({
    redirectUri: `${origin}/auth/callback`,
    slack: { clientId: config.slack.clientId, clientSecret: env.SLACK_CLIENT_SECRET },
    discord: { clientId: config.discord.appId, clientSecret: env.DISCORD_CLIENT_SECRET },
  }),
  onboarding: createOnboarding({ db, provisioner, vault, log }),
});
server.listen(config.web.port, () => {
  console.log(`web listening on :${server.address().port} for ${origin}`);
  if (!provisioner) console.log('machines are off: set ARCHIL_API_KEY, ARCHIL_REGION and ARCHIE_SANDBOX_IMAGE_ID');
  if (provisioner && !provisioner.approved) console.log("Claude sign-in is off: the sandbox image in use hasn't passed the step 4 gate");
  if (!vault) console.log('own API keys are off: set ARCHIE_VAULT_KEY and ARCHIE_VAULT_FILE');
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { server.close(() => process.exit(0)); server.closeAllConnections(); });
