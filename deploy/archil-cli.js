import { createArchilDeployment } from './archil.js';
import { createMaintenance } from './archil-maintenance.js';
import { LIVE_SECRETS, backupKeyOf, liveSecretProblem, serviceEnv } from './archil-plan.js';
import { confirmedArgument, runHostingOperation } from './archil-operator.js';
import { checkHealth } from './health-check.js';
import { describeFailure } from './hosting-reason.js';
import { secretsFromForm, secretsFromTerminal } from './secret-input.js';

async function main([command, settingsFile, recordFile, ...rest]) {
  const planOnly = command === 'plan';
  const action = planOnly ? rest.shift() : command;
  if (!['create', 'update', 'status', 'restore', 'clear-pending', 'adopt', 'secrets'].includes(action) || !settingsFile || !recordFile
      || (planOnly && action === 'status')) throw new Error('Invalid deployment command');
  const backup = action === 'restore' ? rest.shift() : undefined;
  // Secrets: hidden terminal prompts, or with --form <port> a one-time form (a Spindle ! command has no terminal).
  const formPort = action === 'secrets' && rest[0] === '--form' ? Number(rest.splice(0, 2)[1]) : undefined;
  if (formPort !== undefined && !(Number.isInteger(formPort) && formPort >= 1024 && formPort <= 65535)) throw new Error('Use --form <port 1024-65535>');
  if (action === 'secrets' && !planOnly && formPort === undefined && !process.stdin.isTTY) {
    throw new Error('The secrets prompts need a terminal; without one, use --form <port>');
  }
  if ((planOnly || action === 'status') && rest.length) throw new Error('Unexpected arguments');
  const confirmed = planOnly || action === 'status' ? undefined : confirmedArgument(rest);
  const result = await runHostingOperation({
    action, planOnly, settingsFile, recordFile, backup, confirmed,
    operate: async ({ guard, record, cfg }) => {
      const deployment = createArchilDeployment({
        resources: guard.deployment, record, maintenance: createMaintenance({ backupKey: backupKeyOf(cfg), vaultKey: cfg.env?.ARCHIE_VAULT_KEY }), checkHealth,
        region: cfg.region,
      });
      if (action === 'secrets') {
        const check = (secrets) => liveSecretProblem(secrets, cfg);
        const secrets = formPort === undefined ? await secretsFromTerminal(LIVE_SECRETS, check)
          : await secretsFromForm(LIVE_SECRETS, check, { port: formPort, code: confirmed.slice(0, 8) });
        return deployment.setSecrets(secrets);
      }
      if (action === 'clear-pending') return deployment.clearPending();
      if (action === 'adopt') return deployment.adoptPending();
      return deployment[action](action === 'restore' ? backup : {
        ...cfg, env: serviceEnv(cfg),
      });
    },
  });
  if (result) console.log(JSON.stringify(result, null, 2));
}

main(process.argv.slice(2)).catch((error) => {
  console.error('Deployment refused or incomplete. Check the settings and confirmed plan before retrying.');
  // A code from a fixed list, never the message: messages can carry addresses or IDs.
  console.error(describeFailure(error));
  process.exitCode = 1;
});
