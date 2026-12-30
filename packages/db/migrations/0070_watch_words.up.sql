-- For a watch. last_text: the words of the page at the last look, so that a bot is shown what changed; null until its next look. looked_at: when the page
-- was last read. failed_looks: how often in a row it couldn't be read since.
ALTER TABLE triggers ADD COLUMN last_text text, ADD COLUMN looked_at timestamptz, ADD COLUMN failed_looks integer NOT NULL DEFAULT 0;
