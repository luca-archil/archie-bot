-- As the version before keeps them: the beginning. Locked first, so that no other long one comes in between.
LOCK TABLE talk IN ACCESS EXCLUSIVE MODE;
UPDATE talk SET said = CASE WHEN char_length(said) > 2000 THEN left(said, 1999) || '…' ELSE said END, answer = CASE WHEN char_length(answer) > 2000 THEN left(answer, 1999) || '…' ELSE answer END
  WHERE char_length(said) > 2000 OR char_length(answer) > 2000;
ALTER TABLE talk DROP CONSTRAINT talk_said_check, DROP CONSTRAINT talk_answer_check,
  ADD CONSTRAINT talk_said_check CHECK (char_length(said) <= 2000), ADD CONSTRAINT talk_answer_check CHECK (char_length(answer) <= 2000);
