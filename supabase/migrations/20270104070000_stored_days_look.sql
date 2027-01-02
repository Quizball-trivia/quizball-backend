SET LOCAL lock_timeout = '3s';
INSERT INTO harness.policies (key, value, note)
SELECT 'days.' || g || '.judge.stored', 'false', 'The Day Judge reads stored days nobody has read, twelve a night. He only looks; what is weak is written down for a person.'
  FROM unnest(ARRAY['shared-player', 'tenable', 'dato-falso', 'card-detective', 'conexiones', 'buscaminas']) AS g
ON CONFLICT (key) DO NOTHING;
