-- A write a bot asked for through the tool relay, waiting for its owner's yes. The request is stored once, as it was
-- validated (tool and arguments as text), and never changes: the card shows it, the press approves it, and what is sent
-- is that same text. A press must come from the owner, on the card that was sent, while it is pending and not expired;
-- one statement moves it to approved or declined, and one statement consumes an approval, so each approval is used once.
CREATE TABLE tool_approvals (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL,
  bot_id         uuid NOT NULL,
  run_id         uuid NOT NULL,
  connection_id  uuid NOT NULL,
  grant_id       uuid,
  tool           text NOT NULL,
  args_json      text NOT NULL,
  digest         text NOT NULL,   -- sha256 of the tool name and the stored text; checked again when the approval is used
  outcome        text CHECK (outcome IN ('sent', 'failed', 'unknown', 'not_sent')),  -- unknown: the tool may have taken it, never sent again; not_sent: it was used up but stopped before going out
  status         text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'declined', 'expired', 'cancelled', 'consumed')),
  created_at     timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz NOT NULL,
  decided_at     timestamptz,
  consumed_at    timestamptz,
  card_after     timestamptz NOT NULL DEFAULT now(),
  card_tries     int NOT NULL DEFAULT 0,
  shown          jsonb,          -- the tool's name and host as they were when asked: the card shows these, not whatever the row says later
  card_surface   text,
  card_dm        uuid,           -- the exact DM verification the card went through
  card_actor     text,           -- the exact person it was sent to; only that person's press counts
  card_workspace text,           -- the workspace the card was sent in: a press must come from it
  dispatched_at  timestamptz,    -- set once, just before the call goes out, and only while the approval is still in time
  card_ref       jsonb,          -- the DM message that was sent: only a press on that message counts
  card_closed_at timestamptz,    -- its buttons are gone
  FOREIGN KEY (run_id, user_id) REFERENCES runs (id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (bot_id, user_id) REFERENCES bots (id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (connection_id, user_id) REFERENCES connections (id, user_id) ON DELETE CASCADE
);
CREATE INDEX tool_approvals_pending_idx ON tool_approvals (user_id, status);
CREATE INDEX tool_approvals_card_idx ON tool_approvals (card_after) WHERE card_ref IS NULL AND status = 'pending';

-- The direct message a person started with archie (the shared app), one per workspace. Written by the gateway only from a signed
-- one-to-one DM from the person's own linked identity, never from a channel or a group. A call's approval card goes only to it, and
-- is refused if there is none. Unlinking that identity, or deleting the account, deletes the row.
-- The person is part of the key, so the DM can never be recorded for an identity that belongs to somebody else.
ALTER TABLE identities ADD CONSTRAINT identities_owner_key UNIQUE (user_id, surface, workspace_id, external_user_id);
CREATE TABLE owner_dms (
  user_id           uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  surface           text NOT NULL,
  workspace_id      text NOT NULL DEFAULT '',
  external_user_id  text NOT NULL,
  channel_id        text NOT NULL,
  verif             uuid NOT NULL DEFAULT gen_random_uuid(),  -- changes whenever the DM, person or app behind it changes: a card is tied to one verification, never to a later one that looks the same
  app               text NOT NULL,   -- the shared app this DM is with: a card is never sent through a different one
  verified_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, surface, workspace_id),
  FOREIGN KEY (user_id, surface, workspace_id, external_user_id) REFERENCES identities (user_id, surface, workspace_id, external_user_id) ON DELETE CASCADE
);
