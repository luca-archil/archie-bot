// The manager's entry: it does not start in production unless its database login is an isolated slack_managed_manager login.
// The program that runs it passes requireSlackManagedLogin from @archie/db as `requireLogin`; this package does not depend on the database package.
import { createAdminClient } from './admin-client.js';
import { createManager } from './manager.js';

/**
 * @param {object} o  @param {{ query: Function }} o.db
 * @param {(db: object, service: 'manager') => Promise<void>} o.requireLogin
 * @param {Record<string, string|undefined>} o.env  NODE_ENV only is read here
 * @param {typeof fetch} o.fetch  @param {string} o.configToken  the app configuration token, read by the caller from the manager's own secret file
 */
export async function startManager({ db, requireLogin, env, fetch, configToken, log = () => {}, ...manager }) {
  try {
    await requireLogin(db, 'manager');
  } catch (e) {
    if (env.NODE_ENV === 'production') throw e;
    log('manager: its database login is not isolated; allowed outside production only');
  }
  return createManager({ db, admin: createAdminClient({ fetch, token: configToken }), log, ...manager });
}
