-- What the gateway's copy of the Discord tokens last held. The web program writes it after each successful publish: the database clock
-- at the moment its look at the apps began (snapshot_at), the last time it wrote (beat_at), and the owners whose tokens were in it.
-- Deleting an account waits for a copy whose look began after that person's tokens were deleted and that does not hold them.
CREATE TABLE gateway_copy_ack (
  id          integer PRIMARY KEY CHECK (id = 1),
  snapshot_at timestamptz NOT NULL,
  beat_at     timestamptz NOT NULL,
  owners      uuid[] NOT NULL DEFAULT '{}'
);
