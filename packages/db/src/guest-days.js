// How often a bot answered other people, for its owner's page: a number for each person and day (UTC), never what anybody wrote or where. The messages
// themselves (guest_messages) are gone after a day. The owner's own use is in runs, and is counted from there.

/** days: how long a number is kept, and how far back the page counts. week: its shorter count. people: the most the page lists. */
export const USE_LIMITS = Object.freeze({ days: 30, week: 7, people: 50 });

/** Migration 0047. */
export function guestDaysSql() {
  return `-- How many messages of somebody else (guest, as in guest_messages) a bot answered on one day.
CREATE TABLE guest_days (
  user_id uuid NOT NULL,
  bot_id  uuid NOT NULL,
  day     date NOT NULL,
  surface text NOT NULL,
  guest   text NOT NULL,
  answers integer NOT NULL DEFAULT 1,
  PRIMARY KEY (bot_id, day, surface, guest),
  FOREIGN KEY (bot_id, user_id) REFERENCES bots (id, user_id) ON DELETE CASCADE
);
CREATE INDEX guest_days_day_idx ON guest_days (day);

-- What is still remembered of the last ${USE_LIMITS.days} days, so that the count doesn't start from nothing: up to 50 exchanges of each channel, less what was forgotten.
INSERT INTO guest_days (user_id, bot_id, day, surface, guest, answers)
  SELECT user_id, bot_id, (created_at AT TIME ZONE 'UTC')::date, split_part(place, ':', 1), who, count(*) FROM talk
   WHERE who IS NOT NULL AND created_at > now() - interval '${USE_LIMITS.days} days' GROUP BY 1, 2, 3, 4, 5;

-- The rights runtime.js gives: the worker counts and clears, the owner's page reads, the gateway has none.
DO $rights$
DECLARE s text := current_schema();
BEGIN
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I.guest_days TO archie_worker', s);
  EXECUTE format('GRANT SELECT ON %I.guest_days TO archie_web', s);
END
$rights$;
`;
}
