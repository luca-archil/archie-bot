-- A row once the owner has been at the switch, one for each bot. quiet_from and quiet_to: whole hours in the owner's time zone; time_zone is the one of the
-- browser it was set in, for an owner who never told archie theirs. status, claim_id and lease_until: one look, as for join_looks. next_at: when to look
-- again. looks: those of looked_on. writes: the full answers begun on wrote_on. said_at: the last time it wrote to them. unanswered: how often in a row they said nothing after that.
CREATE TABLE bot_check_ins (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL,
  bot_id      uuid NOT NULL UNIQUE,
  enabled     boolean NOT NULL DEFAULT false,
  per_day     smallint NOT NULL DEFAULT 1 CHECK (per_day BETWEEN 1 AND 3),
  quiet_from  smallint NOT NULL DEFAULT 21 CHECK (quiet_from BETWEEN 0 AND 23),
  quiet_to    smallint NOT NULL DEFAULT 9 CHECK (quiet_to BETWEEN 0 AND 23),
  time_zone   text NOT NULL,
  next_at     timestamptz NOT NULL DEFAULT now(),
  status      text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'running')),
  claim_id    uuid,
  lease_until timestamptz,
  looked_on   date,
  looks       integer NOT NULL DEFAULT 0,
  wrote_on    date,
  writes      integer NOT NULL DEFAULT 0,
  said_at     timestamptz,
  unanswered  integer NOT NULL DEFAULT 0,
  CHECK (quiet_from <> quiet_to),
  FOREIGN KEY (bot_id, user_id) REFERENCES bots (id, user_id) ON DELETE CASCADE
);
CREATE INDEX bot_check_ins_due_idx ON bot_check_ins (next_at) WHERE enabled;
-- One look at a time for each owner.
CREATE UNIQUE INDEX bot_check_ins_one_running_idx ON bot_check_ins (user_id) WHERE status = 'running';

-- The rights runtime.js gives: the owner's page switches it, the worker looks and can't change what the owner chose, the gateway has none.
DO $rights$
DECLARE s text := current_schema();
BEGIN
  EXECUTE format('GRANT SELECT, UPDATE (status, claim_id, lease_until, next_at, looked_on, looks, wrote_on, writes, said_at, unanswered) ON %I.bot_check_ins TO archie_worker', s);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I.bot_check_ins TO archie_web', s);
END
$rights$;
