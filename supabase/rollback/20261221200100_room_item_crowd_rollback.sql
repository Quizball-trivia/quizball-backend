-- Undoes Elo itself. To undo only the renumbering (staging had Elo under 20261220140000 already), run nothing.
-- To apply Elo again later, delete this file's version from supabase_migrations.schema_migrations too.
DROP TABLE IF EXISTS public.room_item_crowd;
