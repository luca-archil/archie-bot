const isObject = (v, keys) => !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).sort().join() === keys;
// Discord accounts have no workspace: ''.
const isChat = (c) => isObject(c, 'id,surface,workspaceId') && Object.values(c).every((v) => typeof v === 'string' && !v.includes('\0')) && !!c.surface && !!c.id;

/** The web server supplies the authenticated user, after its JSON and origin checks. */
export const accountRoutes = {
  /** chats: the list from /api/state that the person was shown. If it isn't theirs any more, nothing changes. */
  'POST /api/account/delete': async (user, body, { db }) => {
    if (!isObject(body, 'chats,confirm') || body.confirm !== 'delete my account'
      || !Array.isArray(body.chats) || !body.chats.length || !body.chats.every(isChat)) return { error: 'confirmation_required' };
    const userId = typeof user === 'string' ? user : user.id;
    const { rows: [{ result }] } = await db.query('SELECT confirm_account_deletion($1, $2::jsonb) AS result', [userId, JSON.stringify(body.chats)]);
    return result === 'deleting' ? { deleting: true } : { error: result };
  },
};
