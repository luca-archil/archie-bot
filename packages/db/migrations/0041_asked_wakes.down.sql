-- Their rights go with them. What was set with them stays, like any other wake.
DROP FUNCTION asked_changes_press(uuid, uuid, boolean, text, text, text, text, text);
DROP FUNCTION asked_changes_propose(uuid, uuid, jsonb, text, int);
DROP TABLE asked_changes;
