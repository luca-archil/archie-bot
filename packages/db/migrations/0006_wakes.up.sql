-- A watch reserves its next check before doing network I/O. The claim fences
-- a late response after a pause, delete, restart or later check.
ALTER TABLE triggers ADD COLUMN watch_claim uuid;
ALTER TABLE runs ADD COLUMN background_budget_day date;
ALTER TABLE runs ADD COLUMN wake_state text CHECK (wake_state IN ('dispatched', 'cancelled'));
ALTER TABLE runs ADD COLUMN wake_unstarted boolean NOT NULL DEFAULT false;

-- A durable per-bot count keeps concurrent workers and queued work from
-- previous days under the daily cap, regardless of run retention.
CREATE TABLE background_run_days (
  bot_id uuid NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
  day date NOT NULL,
  enqueued integer NOT NULL DEFAULT 0 CHECK (enqueued BETWEEN 0 AND 20),
  started integer NOT NULL DEFAULT 0 CHECK (started BETWEEN 0 AND 20),
  notified_at timestamptz,
  PRIMARY KEY (bot_id, day)
);

CREATE INDEX background_run_days_pending_idx ON background_run_days (day, bot_id)
  WHERE started = 20 AND notified_at IS NULL;

-- Chat retries can outlive a later, independent change to the trigger.
CREATE TABLE wake_command_results (
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  request_id text NOT NULL,
  result jsonb,
  PRIMARY KEY (user_id, request_id)
);

-- Called in one database statement on the shared connection. Acquire the
-- trigger's lock before looking for queued runs, so an enqueue that won that
-- lock is visible to the cancellation. Dispatched runs can finish their
-- current attempt, but cannot retry after cancellation.
CREATE FUNCTION change_wake_trigger(
  owner_id uuid, request_key text, action text, wake_kind text, target_id uuid,
  next_due timestamptz, expected_due timestamptz, wake_spec jsonb, created timestamptz
) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  selected triggers%ROWTYPE;
  answer jsonb;
  cancelled integer;
BEGIN
  IF request_key IS NOT NULL THEN
    INSERT INTO wake_command_results (user_id, request_id) VALUES (owner_id, request_key)
      ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN
      RETURN (SELECT result FROM wake_command_results WHERE user_id = owner_id AND request_id = request_key);
    END IF;
  END IF;

  IF action = 'add' THEN
    INSERT INTO triggers (bot_id, kind, spec, next_run_at, created_at)
      SELECT b.id, wake_kind, wake_spec, next_due, created
      FROM bots b WHERE b.id = target_id AND b.user_id = owner_id AND b.deleted_at IS NULL
      RETURNING * INTO selected;
  ELSE
    SELECT t.* INTO selected FROM triggers t JOIN bots b ON b.id = t.bot_id
      WHERE t.id = target_id AND t.kind = wake_kind AND b.user_id = owner_id AND b.deleted_at IS NULL
      FOR UPDATE OF t;
    IF FOUND THEN
      IF action IN ('pause', 'delete') THEN
        WITH affected AS (
          UPDATE runs SET wake_state = 'cancelled',
            status = CASE WHEN wake_state = 'dispatched' THEN status ELSE 'cancelled' END,
            finished_at = CASE WHEN wake_state = 'dispatched' THEN finished_at ELSE now() END,
            claim_id = CASE WHEN wake_state = 'dispatched' THEN claim_id END,
            lease_until = CASE WHEN wake_state = 'dispatched' THEN lease_until END
            WHERE trigger_id = selected.id AND status IN ('queued', 'running') AND wake_state IS DISTINCT FROM 'cancelled'
            RETURNING status
        )
        SELECT count(*) INTO cancelled FROM affected WHERE status = 'cancelled';
        IF action = 'delete' THEN
          DELETE FROM triggers WHERE id = selected.id;
        ELSE
          UPDATE triggers SET enabled = false, watch_claim = NULL,
            next_run_at = CASE WHEN selected.kind = 'task' AND cancelled > 0 AND selected.next_run_at IS NULL
              THEN (selected.spec->>'due')::timestamptz ELSE selected.next_run_at END
            WHERE id = selected.id RETURNING * INTO selected;
        END IF;
      ELSIF action = 'resume' AND NOT selected.enabled THEN
        IF selected.kind = 'task' AND selected.next_run_at IS NULL THEN
          answer := jsonb_build_object('error', 'task_fired');
        ELSIF next_due IS NOT NULL AND selected.next_run_at IS NOT DISTINCT FROM expected_due THEN
          UPDATE triggers SET enabled = true, next_run_at = next_due
            WHERE id = selected.id RETURNING * INTO selected;
        ELSE
          selected := NULL;
        END IF;
      END IF;
    END IF;
  END IF;

  IF answer IS NULL AND selected.id IS NOT NULL THEN
    answer := jsonb_build_object('id', selected.id, 'botId', selected.bot_id, 'kind', selected.kind,
      'spec', selected.spec, 'enabled', selected.enabled, 'nextRunAt', selected.next_run_at);
  END IF;
  IF request_key IS NOT NULL THEN
    UPDATE wake_command_results SET result = CASE WHEN answer ? 'id' THEN jsonb_build_object('id', answer->'id') ELSE answer END
      WHERE user_id = owner_id AND request_id = request_key;
  END IF;
  RETURN answer;
END;
$$;

-- Save the outcome of a run that provisioning confirmed did not start. Take the trigger
-- lock first, as in change_wake_trigger, so a concurrent pause either sees
-- the requeued run or leaves a cancellation for this operation to finish.
CREATE FUNCTION finish_unstarted_run(run_key uuid, owner_claim uuid, wake_id uuid, retry_delay integer, exhausted boolean)
RETURNS text LANGUAGE plpgsql AS $$
DECLARE changed text;
BEGIN
  PERFORM 1 FROM triggers WHERE id = wake_id FOR UPDATE;
  UPDATE runs SET status = CASE WHEN wake_state = 'cancelled' THEN 'cancelled' WHEN exhausted THEN 'failed' ELSE 'queued' END,
    not_before = now() + retry_delay * interval '1 millisecond',
    finished_at = CASE WHEN wake_state = 'cancelled' OR exhausted THEN now() END,
    error = CASE WHEN wake_state = 'cancelled' THEN 'wake cancelled' WHEN exhausted THEN 'stuck' END,
    wake_state = NULL, wake_unstarted = false, claim_id = NULL, lease_until = NULL
    WHERE id = run_key AND claim_id = owner_claim AND status = 'running' AND lease_until > now()
      AND (retry_delay IS NOT NULL OR exhausted OR wake_state = 'cancelled')
    RETURNING status INTO changed;

  IF changed IS NULL AND retry_delay IS NULL AND NOT exhausted THEN
    -- The worker sends the final notice while it still holds the claim.
    -- A replacement claim must be able to close this run if delivery stalls.
    UPDATE runs SET wake_unstarted = true
      WHERE id = run_key AND claim_id = owner_claim AND status = 'running' AND lease_until > now();
  ELSIF changed = 'cancelled' THEN
    UPDATE triggers SET next_run_at = (spec->>'due')::timestamptz
      WHERE id = wake_id AND kind = 'task' AND NOT enabled AND next_run_at IS NULL;
  END IF;
  RETURN changed;
END;
$$;
