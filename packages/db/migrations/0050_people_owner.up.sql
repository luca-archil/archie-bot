-- The user the chat account on record as the owner belongs to. The account itself stays unread. since: the last change that ends what p_person was
-- let in for: another owner or restore, or taken off the list. It only grows, so being let in again later doesn't bring that back.
CREATE FUNCTION people_owner(p_person text) RETURNS TABLE (id uuid, since bigint) LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT i.user_id, (SELECT max(c.revision) FROM people_changes c WHERE c.action IN ('begin', 'hold') OR (c.action = 'remove' AND c.person = p_person))
  FROM people_policy p JOIN identities i
    ON (i.surface, i.workspace_id, i.external_user_id) = (split_part(p.owner, ':', 1), p.owner_workspace, split_part(p.owner, ':', 2));
$f$;

DO $grants$
DECLARE
  s text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.people_owner(text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.people_owner(text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.people_owner(text) TO %I', s, 'archie_web');
END
$grants$;
