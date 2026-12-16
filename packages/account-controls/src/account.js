/** The web server supplies the authenticated user, after its JSON and origin checks. */
export const accountRoutes = {
  'POST /api/account/delete': async (user, body, { db }) => {
    if (body?.confirm !== 'delete my account' || Object.keys(body).length !== 1) return { error: 'confirmation_required' };
    const userId = typeof user === 'string' ? user : user.id;
    const { rows: [result] } = await db.query(
      `WITH identity AS (
         SELECT surface, workspace_id, external_user_id FROM identities WHERE user_id = $1 ORDER BY created_at, id LIMIT 1
       ), marked AS (
         UPDATE users SET deleting_at = now() WHERE id = $1 AND deleting_at IS NULL
           AND EXISTS (SELECT 1 FROM identity) RETURNING id
       ), triggers_off AS (
         UPDATE triggers t SET enabled = false
         FROM bots b JOIN marked m ON m.id = b.user_id WHERE t.bot_id = b.id
       ), cancelled_runs AS (
         UPDATE runs r SET status = 'cancelled', finished_at = now(), claim_id = NULL, lease_until = NULL
         FROM marked m WHERE r.user_id = m.id AND r.status IN ('queued', 'running')
       ), cancelled_jobs AS (
         UPDATE chores c SET status = 'failed'
         FROM marked m WHERE c.user_id = m.id AND c.kind <> 'delete_user' AND c.status = 'queued'
       ), sessions AS (
         DELETE FROM web_sessions s USING marked m WHERE s.user_id = m.id
       ), links AS (
         DELETE FROM connect_links l USING identities i, marked m
         WHERE i.user_id = m.id AND (i.surface, i.workspace_id, i.external_user_id) = (l.surface, l.workspace_id, l.external_user_id)
       ), queued AS (
         INSERT INTO chores (user_id, kind, args, tell)
         SELECT m.id, 'delete_user', '{}', jsonb_build_object(
           'surface', i.surface, 'workspaceId', i.workspace_id, 'externalUserId', i.external_user_id)
         FROM marked m CROSS JOIN identity i RETURNING id
       ) SELECT EXISTS (SELECT 1 FROM queued) OR EXISTS (
         SELECT 1 FROM users WHERE id = $1 AND deleting_at IS NOT NULL
       ) AS deleting`, [userId]);
    // A concurrent UPDATE can see a newer row than this statement's snapshot.
    if (result.deleting) return { deleting: true };
    const { rows } = await db.query('SELECT 1 FROM users WHERE id = $1 AND deleting_at IS NOT NULL', [userId]);
    return rows.length ? { deleting: true } : { error: 'not_found' };
  },
};
