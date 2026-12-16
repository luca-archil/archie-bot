import { loadConfig } from '@archie/core';
import { connect } from '@archie/db';
import { createSlack } from '@archie/slack';
import { createMachines } from '@archie/web';
import { createWorker } from './worker.js';

const config = loadConfig();
const { env } = process;
const log = (event, fields = {}) => console.log(['worker:', event, ...Object.entries(fields).map(([k, v]) => `${k}=${v}`)].join(' '));
const { appId, teamId } = config.slack;
const slack = appId && teamId && env.SLACK_BOT_TOKEN ? createSlack({ appId, teamId, botToken: env.SLACK_BOT_TOKEN }) : null;
const db = await connect(config.databaseUrl);
const { provisioner, onboarding } = await createMachines({ config, env, db, log });
const worker = createWorker({ db, log, onboarding, provisioner: slack ? provisioner : null, surfaces: { slack }, origin: config.web.origin ?? `http://localhost:${config.web.port}` });
if (!slack) log('Slack is off: set SLACK_APP_ID, SLACK_TEAM_ID and SLACK_BOT_TOKEN');
await worker.start();
// When started by deploy/start.js: say now and then that this still runs and the database still answers.
if (process.send) {
  const beat = async () => {
    await db.query('SELECT 1').then(() => process.send({ up: true }), () => {});
    setTimeout(beat, 5000).unref();
  };
  await beat();
}
const keepAlive = setInterval(() => {}, 1 << 30); // also when bots are off, so a supervisor doesn't restart it
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    clearInterval(keepAlive);
    await worker.stop();
    process.exit(0);
  });
}
if (process.send) process.on('disconnect', () => process.kill(process.pid, 'SIGTERM')); // deploy/start.js is gone
