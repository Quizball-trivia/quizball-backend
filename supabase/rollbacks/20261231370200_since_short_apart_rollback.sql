-- Undoes 20261231370200_since_short_apart.sql. What the three notes know goes back into the old one first, for the servers
-- from before read only that: a line that is short by its own note since then, or not any more, would be told wrong by them.
BEGIN;
SET LOCAL lock_timeout = '5s';
WITH apart AS (SELECT substr(key, 13) AS line, value FROM harness.policies WHERE key IN ('since.short.kick-off', 'since.short.daily-challenges', 'since.short.guess-the-goal') FOR UPDATE),
     old AS (SELECT value FROM harness.policies WHERE key = 'since.short.slow' FOR UPDATE),
     -- A line whose own note is older than the old one: a server from before has looked since, and its word stays.
     newer AS (SELECT a.line, a.value FROM apart a WHERE (a.value ->> 'at')::timestamptz >= coalesce((SELECT (o.value ->> 'at')::timestamptz FROM old o), '-infinity')),
     whole AS (
       SELECT coalesce((SELECT o.value -> 'of' FROM old o), '{}') - coalesce((SELECT array_agg(n.line) FROM newer n), '{}')
                || coalesce((SELECT jsonb_object_agg(n.line, n.value -> 'of' -> n.line) FROM newer n WHERE n.value -> 'of' ? n.line), '{}') AS lines,
              (SELECT n.value -> 'at' FROM newer n ORDER BY (n.value ->> 'at')::timestamptz DESC LIMIT 1) AS at)
INSERT INTO harness.policies (key, value, note)
  SELECT 'since.short.slow', jsonb_build_object('at', w.at, 'of', w.lines), 'Written by HQ itself: since when' FROM whole w WHERE w.at IS NOT NULL
ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now();
DELETE FROM harness.policies WHERE key IN ('since.short.kick-off', 'since.short.daily-challenges', 'since.short.guess-the-goal');
DO $$ BEGIN
  IF to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
    DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261231370200';
  END IF;
END $$;
COMMIT;
