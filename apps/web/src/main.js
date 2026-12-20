import { allowList, loadConfig, stopWithLauncher, cgroupFields } from '@archie/core';
import { connectRuntime } from '@archie/db';
import { createMachines } from './machines.js';
import { createOAuth } from './oauth.js';
import { createWeb } from './server.js';

stopWithLauncher();
const config = loadConfig();
const { env } = process;
const log = (event, fields = {}) => console.log(['web:', event, ...Object.entries(fields).map(([k, v]) => `${k}=${v}`)].join(' '));
log('cgroup', cgroupFields()); // read-only: where this process sits and its memory and process numbers
const origin = config.web.origin ?? `http://localhost:${config.web.port}`;
const db = await connectRuntime(config.databaseUrl);
const { vault, provisioner, onboarding, connections, discordApps } = await createMachines({ config, env, db, log });

const server = createWeb({
  db, origin, log,
  oauth: createOAuth({
    redirectUri: `${origin}/auth/callback`,
    slack: { clientId: config.slack.clientId, clientSecret: env.SLACK_CLIENT_SECRET },
    discord: { clientId: config.discord.appId, clientSecret: env.DISCORD_CLIENT_SECRET },
  }),
  onboarding, connections, discordApps,
  allowed: allowList(config.allowed),
});
// Tokens of unlinked or replaced apps are deleted when that happens; this finishes what a crash left, and on a schedule.
const sweepApps = () => discordApps?.sweep().catch((err) => log('discord token sweep failed', { error: err.message }));
sweepApps();
setInterval(sweepApps, 10 * 60_000).unref();
server.listen(config.web.port, config.host, () => {
  process.send?.({ up: true, port: server.address().port }); // when started by deploy/start.js
  console.log(`web listening on :${server.address().port} for ${origin}`);
  if (!provisioner) console.log('machines are off: set ARCHIL_API_KEY, ARCHIL_REGION and ARCHIE_SANDBOX_IMAGE_ID');
  if (provisioner && !provisioner.approved) console.log("Claude sign-in is off: the sandbox image in use hasn't passed the step 4 gate");
  if (!vault) console.log('own API keys are off: set ARCHIE_VAULT_KEY and ARCHIE_VAULT_FILE');
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { server.close(() => process.exit(0)); server.closeAllConnections(); });
