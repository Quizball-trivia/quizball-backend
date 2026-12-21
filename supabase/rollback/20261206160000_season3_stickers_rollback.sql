-- Rollback for 20261206160000_season3_stickers.sql (drops the Season 3 sticker tables and everything in them).
-- DESTRUCTIVE: only for an environment where no pack was ever sold. Once coins have bought packs, roll back by setting
-- SEASON3_STICKERS_ENABLED=false (tables, receipts and paid packs stay, so they can still be delivered or refunded);
-- after this script the migration ledger must also forget 20261206160000 before it can be applied again.
SET LOCAL lock_timeout = '5s';
DROP TABLE IF EXISTS public.sticker_drop_state;
DROP TABLE IF EXISTS public.sticker_grants;
DROP TABLE IF EXISTS public.user_stickers;
DROP TABLE IF EXISTS public.sticker_defs;
