-- Jobs that were handed over and not begun yet are dropped: without these columns nothing would tell them from others.
UPDATE runs SET status = 'cancelled', error = 'hand-offs removed', finished_at = now() WHERE handed_from IS NOT NULL AND status = 'queued';
DROP FUNCTION bot_hand_off(uuid, uuid, uuid, jsonb, integer);
DROP INDEX runs_handed_root_idx;
ALTER TABLE runs DROP COLUMN handed_from, DROP COLUMN handed_root, DROP COLUMN handed_path, DROP COLUMN handed_stopped;
ALTER TABLE bots DROP COLUMN hands_off;
