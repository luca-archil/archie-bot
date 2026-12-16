import { loadConfig } from '@archie/core';
import { connect } from '@archie/db';
import { createSlack } from '@archie/slack';
import { createRouter } from './router.js';
import { createGateway } from './server.js';

const config = loadConfig();
const { env } = process;
const log = (event, fields = {}) => console.log(['gateway:', event, ...Object.entries(fields).map(([k, v]) => `${k}=${v}`)].join(' '));
const { appId, teamId } = config.slack;
// Secrets are read here and nowhere else in this app. The signing secret is used to check each request, so it has to
// be the real value: a placeholder that is swapped on the way out can't work.
const slack = appId && teamId && env.SLACK_SIGNING_SECRET && env.SLACK_BOT_TOKEN
  ? createSlack({ appId, teamId, signingSecret: env.SLACK_SIGNING_SECRET, botToken: env.SLACK_BOT_TOKEN }) : null;
const db = slack ? await connect(config.databaseUrl) : null;
const route = slack ? createRouter({ db, surfaces: { slack }, origin: config.web.origin ?? `http://localhost:${config.web.port}`, botsOn: config.archil.ready }) : null;
const server = createGateway(config, { slack, route, log });
server.listen(config.gateway.port, config.host, () => {
  process.send?.({ up: true, port: server.address().port }); // when started by deploy/start.js
  console.log(`gateway listening on :${server.address().port}`);
  if (config.missing.length) console.log(`not configured yet: ${config.missing.join(', ')}`);
  if (!slack) console.log('Slack is off: set SLACK_APP_ID, SLACK_TEAM_ID, SLACK_SIGNING_SECRET and SLACK_BOT_TOKEN');
  else if (!config.archil.ready) console.log("bots are off: there is no sandbox image that has passed the step 4 gate");
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));
if (process.send) process.on('disconnect', () => process.kill(process.pid, 'SIGTERM')); // deploy/start.js is gone
