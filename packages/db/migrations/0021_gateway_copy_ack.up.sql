-- What a run of the web program may have put in the gateway's copy of the Discord tokens, one row per run of the launcher (a run has its own
-- folder and its own key). `holds` is written before the file is: the owners whose tokens may be in it now, a superset until a later write is
-- confirmed. Deleting an account waits while any run still holds that person. A row goes when its run is stopped (the file removed first)
-- or when a newer run starts (the earlier run's key is gone with it; one launcher instance runs at a time).
CREATE TABLE gateway_copy_ack (
  runtime      text PRIMARY KEY,
  holds        uuid[] NOT NULL DEFAULT '{}',
  confirmed_at timestamptz,
  beat_at      timestamptz NOT NULL DEFAULT clock_timestamp()
);
