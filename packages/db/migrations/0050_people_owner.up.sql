-- The user the chat account on record as the owner belongs to. The account itself stays unread.
CREATE FUNCTION people_owner() RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT i.user_id FROM people_policy p JOIN identities i
    ON (i.surface, i.workspace_id, i.external_user_id) = (split_part(p.owner, ':', 1), p.owner_workspace, split_part(p.owner, ':', 2));
$f$;

DO $grants$
DECLARE
  s text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.people_owner() SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.people_owner() FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.people_owner() TO %I', s, 'archie_web');
END
$grants$;
