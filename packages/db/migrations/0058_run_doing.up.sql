-- What a bot is doing while it works on a run, for archie's own page: one word of STEPS (packages/core/src/steps.js), never what it reads, runs or
-- writes. It counts only while the run is running.
ALTER TABLE runs ADD COLUMN doing text CHECK (doing IN ('reads', 'writes', 'web', 'tool', 'command'));
