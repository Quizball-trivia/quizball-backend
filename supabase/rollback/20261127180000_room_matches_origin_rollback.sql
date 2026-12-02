-- Rollback for 20261127180000_room_matches_origin.sql. Roll the backend back first (queue starts write the column).
ALTER TABLE public.room_matches DROP CONSTRAINT IF EXISTS chk_room_matches_origin;
ALTER TABLE public.room_matches DROP COLUMN IF EXISTS origin;
