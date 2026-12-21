/**
 * A service calls this before it turns managed Slack apps on, and does not start the feature if it throws: its database
 * login must be a member of its one role and nothing more.
 * @param {{ query: Function }} db  @param {'admin'|'manager'|'receiver'|'sender'|'runtime'} service
 */
export async function requireSlackManagedLogin(db, service) {
  const { rows } = await db.query('SELECT slack_managed_login_isolated($1) AS ok', [`slack_managed_${service}`]);
  if (rows[0]?.ok !== true) throw new Error(`this database login is not an isolated slack_managed_${service} login`);
}
