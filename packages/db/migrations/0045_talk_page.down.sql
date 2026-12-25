DROP FUNCTION bot_talk_list(uuid, uuid);
DROP FUNCTION bot_talk_remove(uuid, uuid, text, bigint);
ALTER TABLE threads DROP COLUMN session_forgot;
