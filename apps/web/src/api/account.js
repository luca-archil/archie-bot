const isObject = (v, keys) => !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).sort().join() === keys;
// Discord accounts have no workspace: ''.
const isChat = (c) => isObject(c, 'id,surface,workspaceId') && Object.values(c).every((v) => typeof v === 'string' && !v.includes('\0')) && !!c.surface && !!c.id;

/** The web server supplies the authenticated user, after its JSON and origin checks. */
export const accountRoutes = {
  /** chats: the list from /api/state that the person was shown. If it isn't theirs any more, nothing changes. */
  'POST /api/account/delete': async (user, body, { db, claim }) => {
    if (!isObject(body, 'chats,confirm') || body.confirm !== 'delete my account'
      || !Array.isArray(body.chats) || !body.chats.length || !body.chats.every(isChat)) return { error: 'confirmation_required' };
    const userId = typeof user === 'string' ? user : user.id;
    // One transaction: this can't be taken back, so the sign-in must still stand, and be a recent one, when it is written.
    const result = await db.transaction(async (tx) => {
      await tx.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [userId]); // first, as the routine does: two at once then wait for each other
      if (claim && !(await claim(tx)).fresh) return 'sign_in_again';
      // This page isn't on that list: nobody signed in with it. The routine wants to be shown every one.
      const { rows: page } = await tx.query("SELECT surface, workspace_id AS \"workspaceId\", external_user_id AS id FROM identities WHERE user_id = $1 AND surface = 'web'", [userId]);
      return (await tx.query('SELECT confirm_account_deletion($1, $2::jsonb) AS result', [userId, JSON.stringify([...body.chats, ...page])])).rows[0].result;
    });
    return result === 'deleting' ? { deleting: true } : { error: result };
  },
};
