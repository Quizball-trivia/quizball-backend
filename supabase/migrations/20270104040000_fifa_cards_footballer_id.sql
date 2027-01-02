-- The footballer a card shows, by the footballer release's id. Empty until it is filled; the game then judges as before.
SET LOCAL lock_timeout = '2s';
ALTER TABLE fifa_cards ADD COLUMN IF NOT EXISTS footballer_id TEXT;
