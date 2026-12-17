-- A person has at most one account on each chat service. Two confirmations at the same moment can't get around it.
CREATE UNIQUE INDEX identities_one_per_service_idx ON identities (user_id, surface);
