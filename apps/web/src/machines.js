// The parts that work on people's machines, put together from the settings. archie web and the worker share them.
import { createArchilApi, createPgLocks, createPgStore, createProvisioner } from '@archie/provision';
import { claudeKeyFrom, createOnboarding } from './onboarding.js';
import { openVault } from './vault.js';

/** Secrets come from env here and nowhere else. Each one that is unset turns off only what needs it. */
export async function createMachines({ config, env, db, log }) {
  const vault = env.ARCHIE_VAULT_KEY && env.ARCHIE_VAULT_FILE ? openVault({ file: env.ARCHIE_VAULT_FILE, key: env.ARCHIE_VAULT_KEY }) : null;
  const { region, imageId, gatePassedImageId } = config.archil;
  const provisioner = env.ARCHIL_API_KEY && region && imageId
    ? createProvisioner({ api: await createArchilApi({ region }), store: createPgStore(db), locks: createPgLocks(db), imageId, approvedImageId: gatePassedImageId, claudeKey: claudeKeyFrom({ db, vault }) }) : null;
  return { vault, provisioner, onboarding: createOnboarding({ db, provisioner, vault, log }) };
}
