-- What a rule's messages have to be about is a short text, or isn't there.
ALTER TABLE triggers ADD CONSTRAINT triggers_about_check CHECK (kind <> 'rule' OR NOT spec ? 'about' OR (jsonb_typeof(spec->'about') = 'string' AND length(spec->>'about') BETWEEN 1 AND 200));
