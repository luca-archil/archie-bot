-- Private messages as a home are new here.
UPDATE bots SET home_channel = NULL WHERE home_channel ? 'externalUserId';
ALTER TABLE users DROP COLUMN time_zone;
