import { createArchilDeployment } from './archil.js';
import { createMaintenance, vaultKeyRules } from './archil-maintenance.js';
import { asksDiscordKey, backupKeyOf, deploymentOptions, liveSecretNames, liveSecretProblem, oneSecretProblem } from './archil-plan.js';
import { confirmedArgument, runHostingOperation } from './archil-operator.js';
import { checkHealth } from './health-check.js';
import { describeFailure, describeFallback } from './hosting-reason.js';
import { holdForCapture } from './rehearsal-hold.js';
import { secretsFromForm, secretsFromTerminal } from './secret-input.js';

async function main([command, settingsFile, recordFile, ...rest]) {
  const planOnly = command === 'plan';
  const action = planOnly ? rest.shift() : command;
  // isolation-check changes nothing but the record (archil.js checkIsolation).
  const readOnly = ['status', 'diagnose', 'isolation-check'].includes(action);
  if (!['create', 'update', 'status', 'diagnose', 'isolation-check', 'restore', 'clear-pending', 'adopt', 'secrets', 'discord-key', 'discord-key-remove', 'release-1-return', 'secret', 'secrets-file-off', 'people', 'copy-backups'].includes(action) || !settingsFile
      || !recordFile || (planOnly && readOnly)) throw new Error('Invalid deployment command');
  const backup = action === 'restore' ? rest.shift() : undefined;
  // release-1-return <time>: Archil's time of the stopped update's write, as its watcher saw it. The plan's fingerprint binds it.
  const writtenAt = action === 'release-1-return' ? rest.shift() : undefined;
  // secret <NAME>: the one live secret to change; its value is asked for, never an argument.
  const secret = action === 'secret' ? rest.shift() : undefined;
  // diagnose <image ID>: read-only, like status, so no plan or confirmation (archil.js diagnose).
  const imageId = action === 'diagnose' ? rest.shift() : undefined;
  if (action === 'diagnose' && !/^[a-f0-9]{64}$/.test(imageId ?? '')) throw new Error('Use diagnose <recorded image ID>');
  // Secrets: hidden terminal prompts, or with --form <port> a one-time form (a Spindle ! command has no terminal).
  const typed = ['secrets', 'discord-key', 'discord-key-remove', 'secret'].includes(action);
  const formPort = typed && rest[0] === '--form' ? Number(rest.splice(0, 2)[1]) : undefined;
  if (formPort !== undefined && !(Number.isInteger(formPort) && formPort >= 1024 && formPort <= 65535)) throw new Error('Use --form <port 1024-65535>');
  if (typed && !planOnly && formPort === undefined && !process.stdin.isTTY) {
    throw new Error('The secrets prompts need a terminal; without one, use --form <port>');
  }
  if ((planOnly || readOnly) && rest.length) throw new Error('Unexpected arguments');
  const confirmed = planOnly || readOnly ? undefined : confirmedArgument(rest);
  const result = await runHostingOperation({
    action, planOnly, settingsFile, recordFile, backup, writtenAt, secret, confirmed,
    operate: async ({ guard, record, cfg, state }) => {
      const deployment = createArchilDeployment({
        resources: guard.deployment, record, maintenance: createMaintenance({ backupKey: backupKeyOf(cfg), vaultKey: cfg.env?.ARCHIE_VAULT_KEY }), checkHealth,
        region: cfg.region, hold: (seen) => holdForCapture({ file: `${recordFile}.captured`, ...seen }),
      });
      if (action === 'secrets-file-off') return deployment.setSecret(undefined, undefined, { cfg });
      if (action === 'secret') {
        const check = (secrets) => oneSecretProblem(secrets, cfg, secret);
        const ask = () => (formPort === undefined ? secretsFromTerminal([secret], check) : secretsFromForm([secret], check, { port: formPort }));
        return deployment.setSecret(secret, async () => (await ask())[secret], { cfg });
      }
      if (typed) {
        const asked = { discordKey: asksDiscordKey(action, state) };
        // With a vault file, the typed key must open it, and no new one is offered; without one, any well-formed key.
        const { check, form } = vaultKeyRules(await deployment.readVault(), (secrets) => liveSecretProblem(secrets, cfg, asked), {
          ...asked, discordStarted: state.discordKey !== undefined, discordVault: asked.discordKey ? await deployment.readDiscordVault() : null,
        });
        const secrets = formPort === undefined ? await secretsFromTerminal(liveSecretNames(cfg, asked), check)
          : await secretsFromForm(liveSecretNames(cfg, asked), check, { ...form, port: formPort });
        if (action === 'discord-key-remove') return deployment.removeDiscordKey(secrets, { source: cfg.source, releaseSettings: cfg.releaseSettings });
        return deployment.setSecrets(secrets, { releaseSettings: cfg.releaseSettings, discordKeyStep: action === 'discord-key' });
      }
      if (action === 'diagnose') return deployment.diagnose(imageId);
      if (action === 'isolation-check') return deployment.checkIsolation({ releaseSettings: cfg.releaseSettings });
      if (action === 'release-1-return') return deployment.returnToRelease1({ source: cfg.source, releaseSettings: cfg.releaseSettings, writtenAt });
      if (action === 'people') return deployment.switchPeople(cfg);
      if (action === 'copy-backups') return deployment.copyBackups();
      if (action === 'clear-pending') return deployment.clearPending();
      if (action === 'adopt') return deployment.adoptPending();
      return deployment[action](action === 'restore' ? backup : deploymentOptions(cfg));
    },
  });
  if (result) console.log(JSON.stringify(result, null, 2));
  if ([...(result?.copied ?? []), ...(result?.alreadyThere ?? [])].some(({ restorable }) => !restorable)) {
    console.error('A copy with "restorable": false was not vouched for by the start that took it. It is kept, but restore refuses it.');
  }
  if (result?.notDeleted?.length) console.error('The release is live and recorded, but backups older than 7 days may still be there. The next update tries again.');
  if (result?.notCopied?.length) {
    console.error(`${action === 'update' ? 'The release is live and recorded, but its' : 'A'} database backup has no copy on the backups disk yet. Run copy-backups.`);
    process.exitCode = 1;
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error('Deployment refused or incomplete. Check the settings and confirmed plan before retrying.');
  // A code from a fixed list, never the message: messages can carry addresses or IDs.
  console.error(describeFailure(error));
  const fallback = describeFallback(error);
  if (fallback) console.error(fallback);
  process.exitCode = 1;
});
