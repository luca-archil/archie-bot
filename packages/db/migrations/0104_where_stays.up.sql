-- stays: shared to be kept until its person deletes it, and brought up to date by the page.
ALTER TABLE where_i_am ADD COLUMN stays boolean NOT NULL DEFAULT false;
