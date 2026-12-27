-- Which of archie's own drawings a bot's picture is, and the colour behind it (names of apps/web/public/figures.js), so that archie's page can
-- show the drawing itself and use the colour. No figure: a picture its person sent in, or one from before that isn't known to be a drawing.
-- A colour without a figure is one the bot had before its person sent in a picture.
-- They count only while avatar_drawn_id is the picture's own avatar_id: an earlier version of archie changes a picture without them.
ALTER TABLE bots ADD COLUMN avatar_figure text CHECK (avatar_figure ~ '^[a-z]{1,20}$');
ALTER TABLE bots ADD COLUMN avatar_background text CHECK (avatar_background ~ '^[a-z]{1,20}$');
ALTER TABLE bots ADD COLUMN avatar_drawn_id text;
ALTER TABLE bots ADD CONSTRAINT bots_avatar_drawing CHECK (avatar_figure IS NULL OR avatar_background IS NOT NULL);
