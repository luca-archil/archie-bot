-- A bot whose owner doesn't want it to search the web, for them or for others. Every bot there is goes on as it was.
ALTER TABLE bots ADD COLUMN no_web boolean NOT NULL DEFAULT false;
