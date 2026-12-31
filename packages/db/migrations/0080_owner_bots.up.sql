-- May this user have as many bots as they like? Only the one whose archie this is: the user of the chat account on record as the owner, as in people_owner.
-- A yes or no and nothing else, so that all three programs may ask. Everybody else has the limit in the code (MAX_BOTS).
CREATE FUNCTION bots_unlimited(p_user uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT EXISTS (SELECT 1 FROM people_policy p JOIN identities i
    ON (i.surface, i.workspace_id, i.external_user_id) = (split_part(p.owner, ':', 1), p.owner_workspace, split_part(p.owner, ':', 2))
    WHERE i.user_id = p_user);
$f$;

DO $grants$
DECLARE
  s text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.bots_unlimited(uuid) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.bots_unlimited(uuid) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.bots_unlimited(uuid) TO %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
END
$grants$;
