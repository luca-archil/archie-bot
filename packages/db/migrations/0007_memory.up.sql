-- Facts about a person that all their bots may know. A bot can only suggest one (pending); the person saves or discards it.
-- A discarded or expired one keeps no text, and a discarded one its fingerprint, so that it isn't suggested again.
CREATE TABLE profile_facts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  bot_id uuid REFERENCES bots (id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'saved', 'discarded', 'expired')),
  text text CHECK (char_length(text) BETWEEN 1 AND 300),
  fingerprint text NOT NULL,
  surface text,
  workspace_id text,
  card_after timestamptz NOT NULL DEFAULT now(),
  card_tries integer NOT NULL DEFAULT 0,
  card_sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  CHECK ((text IS NOT NULL) = (status IN ('pending', 'saved')))
);
CREATE UNIQUE INDEX profile_facts_once_idx ON profile_facts (user_id, fingerprint) WHERE status <> 'expired';
CREATE INDEX profile_facts_bot_id_idx ON profile_facts (bot_id);
CREATE INDEX profile_facts_cards_idx ON profile_facts (card_after) WHERE status = 'pending' AND card_sent_at IS NULL;

-- rev goes up with every change to a person's saved facts; written_rev is what their profile disk shows.
-- removed_rev is the last change that took a fact away: none of their bots starts before the disk is at least there.
-- saved_facts and saved_bytes: how many there are and the room they take. Kept here so that two saved at once can't both take the last of it.
CREATE TABLE profiles (
  user_id uuid PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  rev bigint NOT NULL DEFAULT 0,
  written_rev bigint NOT NULL DEFAULT 0,
  removed_rev bigint NOT NULL DEFAULT 0,
  saved_facts integer NOT NULL DEFAULT 0,
  saved_bytes integer NOT NULL DEFAULT 0,
  retry_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX profiles_behind_idx ON profiles (retry_at) WHERE written_rev < rev;
