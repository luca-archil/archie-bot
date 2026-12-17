-- Delete an account only if its chat accounts are exactly the ones the person was shown: one may have been added since,
-- in another tab. shown: [{ surface, workspaceId, id }, ...], as /api/state gives them.
-- The lock waits for an account being added (addAccount takes FOR SHARE), and the statement after it sees that one.
CREATE FUNCTION confirm_account_deletion(owner_id uuid, shown jsonb) RETURNS text LANGUAGE plpgsql AS $$
DECLARE deleting timestamptz;
BEGIN
  SELECT deleting_at INTO deleting FROM users WHERE id = owner_id FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF deleting IS NULL AND EXISTS (
    WITH now_linked AS (SELECT surface, workspace_id, external_user_id FROM identities WHERE user_id = owner_id),
      seen AS (SELECT c->>'surface', c->>'workspaceId', c->>'id' FROM jsonb_array_elements(shown) c)
    (TABLE now_linked EXCEPT TABLE seen) UNION ALL (TABLE seen EXCEPT TABLE now_linked)
  ) THEN RETURN 'accounts_changed'; END IF;
  RETURN CASE WHEN begin_account_deletion(owner_id) THEN 'deleting' ELSE 'not_found' END;
END;
$$;
