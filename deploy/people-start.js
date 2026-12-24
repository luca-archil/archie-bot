// The start that goes by the list of people in the database (packages/db/src/people.js) instead of the lists in the environment.
// The operator says so in the start command, from its signed record (archil-plan.js peopleLaunch): people:<restore id>:<owner>:<workspace>:<app>.
import { createHash } from 'node:crypto';

const PART = /^people:([a-f0-9]{64}):(?:(slack:[UW][A-Z0-9]{1,30}):(T[A-Z0-9]{7,14}):(A[A-Z0-9]{7,14})|(discord:[0-9]{5,20})::([0-9]{17,20}))$/;
const refuse = (code, message) => Object.assign(new Error(message), { code });

/** @returns {{ generation: string, owner: string, workspaceId: string, app: string }|undefined} undefined for anything that is not exactly this part */
export function parsePeople(part) {
  const found = typeof part === 'string' ? PART.exec(part) : null;
  if (!found) return undefined;
  const [, generation, slack, workspace, slackApp, discord, discordApp] = found;
  return { generation, owner: slack ?? discord, workspaceId: workspace ?? '', app: slackApp ?? discordApp };
}

/** Before anything is changed: the owner's workspace and app must be the ones this service runs with. */
export function checkPeople(part, env) {
  const people = parsePeople(part);
  const [workspaceId, app] = people?.owner.startsWith('slack:') ? [env.SLACK_TEAM_ID?.trim(), env.SLACK_APP_ID?.trim()] : ['', env.DISCORD_APP_ID?.trim()];
  if (!people || people.workspaceId !== workspaceId || people.app !== app) throw refuse('PEOPLE_LAUNCH', 'The list of people is for another workspace or app');
  return people;
}

/** What this start says of itself on /healthz, so that the operator knows it from one for another owner or restore. It names nobody. */
export const peopleDigest = (part) => createHash('sha256').update(part).digest('hex');

/**
 * After the migrations and before any program has a login. Nobody is copied from the environment: a new list has only the owner, and is held.
 * A start that does not name the list stops once a database has one: going by the environment again would let removed people back in.
 */
export async function peopleOnStart(db, people, { startPeople, log = console.log }) {
  if (!people) {
    if ((await db.query('SELECT 1 FROM people_policy')).rows.length) throw refuse('PEOPLE_LAUNCH', 'This database has a list of people, and the start does not say so');
    return;
  }
  const { held } = await startPeople(db, people);
  log(`start: who may use archie is in the database${held ? ', held: only the owner until they confirm the list' : ''}`);
}
