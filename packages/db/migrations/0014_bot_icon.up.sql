-- A bot posts under its own name and icon. icon: an emoji's short name, like owl; until one is chosen, archie picks one
-- from the name (botIdentity in packages/core).
ALTER TABLE bots ADD COLUMN icon text CHECK (icon ~ '^[a-z0-9_+-]{1,40}$');
