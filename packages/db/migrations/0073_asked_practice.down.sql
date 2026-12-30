-- Try it now on a card does nothing any more; a run it started goes on.
DROP FUNCTION asked_changes_practice(uuid, uuid, text, text, text, text, text);
ALTER TABLE asked_changes DROP COLUMN practice_run;
