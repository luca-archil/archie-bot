import { constants, createWriteStream } from 'node:fs';
import { mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Archil } from 'disk';
import { postgres } from '@archildata/postgres';
import { connect, migrateUp } from '@archie/db';
import { createArchilDeployment, deploymentRecord } from './archil.js';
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

async function main([action, configFile, recordFile, backup]) {
  if (!['create', 'update', 'status', 'restore'].includes(action) || !configFile || !recordFile) {
    throw new Error('usage: node deploy/archil-cli.js <create|update|status|restore> <settings.json> <record.json> [backup]');
  }
  const config = JSON.parse(await readFile(configFile, 'utf8'));
  const { region, apiKey } = config;
  if (!region || !apiKey) throw new Error('Settings require an Archil region and API key');
  const archil = new Archil({ region, apiKey });
  const record = deploymentRecord(recordFile);
  const deployment = createArchilDeployment({ archil, postgres: postgres(archil), record, region, maintenance, checkHealth });
  const lock = await open(`${recordFile}.lock`, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    await new Promise((resolve, reject) => {
      const helper = spawn('flock', ['--exclusive', '--timeout', '10', '3'], { stdio: ['ignore', 'ignore', 'ignore', lock.fd] });
      helper.once('error', reject);
      helper.once('close', (code) => code === 0 ? resolve() : reject(new Error('Cannot lock the deployment record')));
    });
    const result = await deployment[action](action === 'restore' ? backup : {
      ...config, env: { ...config.env, ARCHIL_API_KEY: apiKey, ARCHIL_REGION: region },
    });
    if (result) console.log(JSON.stringify(result, null, 2));
  } finally { await lock.close(); }
}

main(process.argv.slice(2)).catch(() => {
  console.error('Deployment command failed. Check the deployment record before retrying.');
  process.exitCode = 1;
});
