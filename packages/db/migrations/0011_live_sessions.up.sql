-- Where a live connection to a chat service was, so that a restarted gateway goes on from there and hears what it missed.
-- No one's messages are in it. claim: the process that has it now; an older one that still runs can't write over it.
CREATE TABLE live_sessions (
  id          text PRIMARY KEY, -- the service and our app there, like discord:123
  claim       uuid NOT NULL,
  session     jsonb,
  -- Its process may be going back to it for this long; a newer one waits all of it. Not a time: clocks get changed.
  resuming_ms int NOT NULL DEFAULT 0,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
