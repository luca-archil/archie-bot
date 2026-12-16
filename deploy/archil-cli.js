import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createArchilDeployment } from './archil.js';
import { confirmedArgument, runHostingOperation } from './archil-operator.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { connect, migrateUp } from '@archie/db';
import { capturePair } from './backup-pair.js';
import { restorePair } from './restore-pair.js';

async function optionalObject(disk, key) {
  try { return await disk.getObject(key); }
  catch (error) { if (error.status === 404) return null; throw error; }
}
const archiveName = () => new Date().toISOString().replace(/[:.]/g, '-');

const maintenance = {
  async backup({ data, backups, databaseUrl }) {
    const folder = await mkdtemp(join(tmpdir(), 'archie-update-'));
    try {
      const name = archiveName();
      const dump = join(folder, 'database.dump');
      const vault = await capturePair({
        databaseUrl, readVault: () => optionalObject(data, 'keys.json'),
        output: () => createWriteStream(dump, { mode: 0o600, flags: 'wx' }),
      });
      await backups.putObject(`${name}/database.dump`, await readFile(dump));
      if (vault) await backups.putObject(`${name}/vault.json`, vault);
      await backups.putObject(`${name}/complete.json`, Buffer.from(JSON.stringify({ vault: !!vault })));
    } finally { await rm(folder, { recursive: true, force: true }); }
  },
  async migrate(databaseUrl) {
    const db = await connect(databaseUrl);
    try { await migrateUp(db); } finally { await db.close(); }
  },
  async restore({ data, backups, databaseUrl, backup }) {
    const marker = JSON.parse(Buffer.from(await backups.getObject(`${backup}/complete.json`)));
    if (typeof marker.vault !== 'boolean') throw new Error('Invalid backup manifest');
    const dump = await backups.getObject(`${backup}/database.dump`);
    const vault = marker.vault ? await backups.getObject(`${backup}/vault.json`) : null;
    await restorePair({
      databaseUrl, backup, dump, vault, readVault: () => optionalObject(data, 'keys.json'),
      writeVault: (value) => data.putObject('keys.json', value),
    });
  },
};

async function checkHealth(origin, build) {
  for (let attempt = 0; attempt < 15; attempt++) {
    try {
      const response = await fetch(`${origin}/healthz`, { redirect: 'error', signal: AbortSignal.timeout(4000) });
      if (response.ok && response.headers.get('x-archie-release') === build && (await response.json()).ok === true) return true;
    } catch { /* give the new service time to wake */ }
    await sleep(2000);
  }
  return false;
}

async function main([command, settingsFile, recordFile, ...rest]) {
  const planOnly = command === 'plan';
  const action = planOnly ? rest.shift() : command;
  if (!['create', 'update', 'status', 'restore'].includes(action) || !settingsFile || !recordFile
      || (planOnly && action === 'status')) throw new Error('Invalid deployment command');
  const backup = action === 'restore' ? rest.shift() : undefined;
  if ((planOnly || action === 'status') && rest.length) throw new Error('Unexpected arguments');
  const confirmed = planOnly || action === 'status' ? undefined : confirmedArgument(rest);
  const result = await runHostingOperation({
    action, planOnly, settingsFile, recordFile, backup, confirmed,
    operate: ({ guard, record, cfg }) => {
      const deployment = createArchilDeployment({
        resources: guard.deployment, record, maintenance, checkHealth, region: cfg.region,
      });
      return deployment[action](action === 'restore' ? backup : {
        ...cfg, env: { ...cfg.env, ARCHIL_API_KEY: cfg.runtimeApiKey, ARCHIL_REGION: cfg.region },
      });
    },
  });
  if (result) console.log(JSON.stringify(result, null, 2));
}

main(process.argv.slice(2)).catch(() => {
  console.error('Deployment refused or incomplete. Check the settings and confirmed plan before retrying.');
  process.exitCode = 1;
});
