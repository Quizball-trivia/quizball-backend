ALTER TABLE harness.hurt_days ADD COLUMN fact_key text, ADD COLUMN batch_fact text;
INSERT INTO harness.policies (key,value,note) VALUES
 ('hurt.same_fact','false','Make all days of a game with one and the same mistake in one night. Each game stops for itself above three different mistakes, or when more than a quarter of at least eight days are wrong.')
ON CONFLICT DO NOTHING;
