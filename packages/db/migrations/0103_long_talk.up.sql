-- Long messages are kept whole, so that the bot can look back for any part of them and the page shows and finds all of it.
ALTER TABLE talk DROP CONSTRAINT talk_said_check, DROP CONSTRAINT talk_answer_check,
  ADD CONSTRAINT talk_said_check CHECK (char_length(said) <= 16000), ADD CONSTRAINT talk_answer_check CHECK (char_length(answer) <= 16000);
