-- What a run of the web program may have put in the gateway's copy of the Discord tokens, one row per launcher run (a run has its own folder
-- and its own key; the web program restarting under it keeps both, and its row). `holds` is written before the file is: the owners whose tokens
-- may be in it now, a superset until a later write is confirmed. Deleting an account waits while any run still holds that person, whether or not
-- the canonical token rows are still there. A row goes when its run is stopped (the file removed first), or by an operator who has stopped that run and removed
-- its folder (`host` and `dir` say where). A missing folder or a same-named machine is not evidence. Nothing else removes a row.
CREATE TABLE gateway_copy_ack (
  runtime      text PRIMARY KEY,
  holds        uuid[] NOT NULL DEFAULT '{}',
  confirmed_at timestamptz,
  beat_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  host         text,
  dir          text
);
