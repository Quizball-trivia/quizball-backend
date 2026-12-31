-- Since when Kick Off, the Daily Challenges and Guess the Goal are short was one note with one time; each has its own now
-- (harness.output.ts). What the old note knew goes on, or a line that stands still for days would seem to have begun today.
INSERT INTO harness.policies (key, value, note)
  SELECT 'since.short.' || k.key, jsonb_build_object('at', p.value -> 'at', 'of', jsonb_build_object(k.key, k.value)), 'Written by HQ itself: since when'
    FROM harness.policies p CROSS JOIN LATERAL jsonb_each(p.value -> 'of') k
   WHERE p.key = 'since.short.slow' AND jsonb_typeof(p.value -> 'of') = 'object' AND k.key IN ('kick-off', 'daily-challenges', 'guess-the-goal')
ON CONFLICT (key) DO NOTHING;
