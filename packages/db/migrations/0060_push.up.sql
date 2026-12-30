-- A browser that its person wants notifications on: where its push service takes them, and the browser's own keys, which nobody but it can
-- read them without. It lasts as long as the sign-in it was switched on in: signing out, there or everywhere, ends it.
CREATE TABLE push_devices (
  id           uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(), -- this switching on: the same browser switched on again is another
  session_hash text PRIMARY KEY REFERENCES web_sessions (id_hash) ON DELETE CASCADE,
  user_id      uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  endpoint     text NOT NULL UNIQUE CHECK (char_length(endpoint) <= 1000),
  p256dh       text NOT NULL CHECK (char_length(p256dh) = 87),
  auth         text NOT NULL CHECK (char_length(auth) = 22),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX push_devices_user_idx ON push_devices (user_id);

-- What was sent already: written down first, so that nothing is told twice. Kept for a day.
CREATE TABLE push_notices (
  about      text PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX push_notices_user_idx ON push_notices (user_id);

-- The rights runtime.js gives. The worker reads no session, so it has the two routines below for the devices.
DO $rights$
DECLARE s text := current_schema();
BEGIN
  EXECUTE format('GRANT SELECT, INSERT, DELETE ON %I.push_devices TO archie_web', s);
  EXECUTE format('GRANT SELECT, INSERT, DELETE ON %I.push_notices TO archie_worker', s);
END
$rights$;

-- Where to send one person's notifications: only to browsers where they are signed in now. opened_by: with which chat account,
-- which has to be on the list too.
CREATE FUNCTION push_targets(p_user uuid) RETURNS TABLE (id uuid, endpoint text, p256dh text, auth text, opened_by text) LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT d.id, d.endpoint, d.p256dh, d.auth, s.opened_by FROM push_devices d JOIN web_sessions s ON s.id_hash = d.session_hash AND s.user_id = d.user_id
    JOIN users u ON u.id = d.user_id AND u.deleting_at IS NULL WHERE d.user_id = p_user AND web_session_lives(d.session_hash) ORDER BY d.created_at DESC LIMIT 20
$f$;

-- The push service says that browser is gone. By id: it may have been switched on again since.
CREATE FUNCTION push_gone(p_id uuid) RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$
  DELETE FROM push_devices d WHERE d.id = p_id
$f$;

DO $grants$
DECLARE
  s text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.push_targets(uuid) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.push_targets(uuid) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.push_targets(uuid) TO %I', s, 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.push_gone(uuid) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.push_gone(uuid) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.push_gone(uuid) TO %I', s, 'archie_worker');
END
$grants$;
