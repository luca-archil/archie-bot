-- A disk that is on record here would be left without one, with somebody's files on it: those people's folders are deleted first.
DO $check$
BEGIN
  IF EXISTS (SELECT 1 FROM users WHERE shared_disk_id IS NOT NULL) THEN RAISE EXCEPTION 'shared folders are in use'; END IF;
END
$check$;
DROP TABLE shared_folder_bots;
DROP TABLE shared_folders;
ALTER TABLE users DROP COLUMN shared_disk_id;
