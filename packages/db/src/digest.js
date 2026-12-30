// The morning digest: what a person's bots found for them overnight, in one direct message at a time they picked. Off until they switch it on.
// apps/worker/src/digest.js says which answers wait for it, apps/worker/src/steps/digest.js sends it.

/** waitMs: how long it waits for a bot that is still working when it is time. keepDays: an answer that could not be sent by then is dropped. */
export const DIGEST = Object.freeze({ waitMs: 15 * 60_000, keepDays: 2 });

/** Migration 0069. */
export function digestSql() {
  return `-- A row once the person has been at the switch. minute: when it is sent, in minutes after midnight, in the owner's time zone; time_zone is the one of the
-- browser it was set in, for somebody who never told archie theirs. sent_on: the last day it went out, or began to. claim_id and lease_until: one worker sends it.
CREATE TABLE digests (
  user_id     uuid PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  enabled     boolean NOT NULL DEFAULT false,
  minute      smallint NOT NULL CHECK (minute BETWEEN 1 AND 1439),
  weekdays    boolean NOT NULL DEFAULT false,
  surface     text NOT NULL,
  time_zone   text NOT NULL,
  sent_on     date,
  claim_id    uuid,
  lease_until timestamptz
);
-- The bots that are in it.
CREATE TABLE digest_bots (
  bot_id  uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES digests (user_id) ON DELETE CASCADE,
  FOREIGN KEY (bot_id, user_id) REFERENCES bots (id, user_id) ON DELETE CASCADE
);
CREATE INDEX digest_bots_user_idx ON digest_bots (user_id);
-- An answer that waits for it, gone once it was sent. day: the person's, when it was made. name: the bot's at that time; it is part of the message, so a new
-- name must not move where a long one goes on. sent: how many parts of a long one are there, or may be, in sent_to,
-- one of the person's identities. trying: the next one was asked for, and no answer has come yet.
CREATE TABLE digest_answers (
  run_id     uuid PRIMARY KEY REFERENCES runs (id) ON DELETE CASCADE,
  user_id    uuid NOT NULL REFERENCES digests (user_id) ON DELETE CASCADE,
  bot_id     uuid NOT NULL,
  name       text NOT NULL,
  said       text NOT NULL,
  day        date NOT NULL,
  due_at     timestamptz NOT NULL,
  sent       integer NOT NULL DEFAULT 0,
  sent_to    uuid,
  trying     boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (bot_id, user_id) REFERENCES bots (id, user_id) ON DELETE CASCADE
);
CREATE INDEX digest_answers_user_idx ON digest_answers (user_id);

-- The rights runtime.js gives: the owner's page switches it and can't read what waits; the worker can't change what the owner chose; the gateway has none.
DO $rights$
DECLARE s text := current_schema();
BEGIN
  EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I.digests TO archie_web', s);
  EXECUTE format('GRANT SELECT, INSERT, DELETE ON %I.digest_bots TO archie_web', s);
  EXECUTE format('GRANT SELECT, UPDATE (sent_on, claim_id, lease_until) ON %I.digests TO archie_worker', s);
  EXECUTE format('GRANT SELECT ON %I.digest_bots TO archie_worker', s);
  EXECUTE format('GRANT SELECT, INSERT, DELETE, UPDATE (sent, sent_to, trying) ON %I.digest_answers TO archie_worker', s);
END
$rights$;
`;
}
