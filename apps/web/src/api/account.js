/** The web server supplies the authenticated user, after its JSON and origin checks. */
export const accountRoutes = {
  'POST /api/account/delete': async (user, body, { db }) => {
    if (body?.confirm !== 'delete my account' || Object.keys(body).length !== 1) return { error: 'confirmation_required' };
    const userId = typeof user === 'string' ? user : user.id;
    const { rows: [{ deleting }] } = await db.query('SELECT begin_account_deletion($1) AS deleting', [userId]);
    return deleting ? { deleting: true } : { error: 'not_found' };
  },
};
