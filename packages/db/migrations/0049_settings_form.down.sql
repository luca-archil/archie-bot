DO $rights$
DECLARE s text := current_schema();
BEGIN
  EXECUTE format('REVOKE SELECT (personality, greeting) ON %I.bots FROM archie_gateway', s);
END
$rights$;
