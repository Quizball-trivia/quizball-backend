SET LOCAL lock_timeout = '3s';
INSERT INTO harness.policies (key, value, note)
SELECT 'days.' || g || '.judge.stored', 'false', 'The Day Judge reads stored days nobody has read, the soonest first. He only looks; what is weak is written down for a person.'
  FROM unnest(ARRAY['shared-player', 'tenable', 'dato-falso', 'card-detective', 'conexiones', 'buscaminas']) AS g
ON CONFLICT (key) DO NOTHING;
INSERT INTO harness.policies (key, value, note)
VALUES ('days.stored.per_day', '12', 'How many calls to an AI the readers of stored days may make in a day, all games together, four days each time. A third is kept for the second reader.')
ON CONFLICT (key) DO NOTHING;
