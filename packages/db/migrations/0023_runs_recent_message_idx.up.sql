-- The newest message runs of one person, for "the bot they last used in this channel": a person's recent messages without reading their whole history.
CREATE INDEX runs_user_recent_message_idx ON runs (user_id, created_at DESC) WHERE trigger_kind = 'message';
