ALTER TABLE harness.hurt_days ADD COLUMN fact_key text, ADD COLUMN batch_fact text;
INSERT INTO harness.policies (key,value,note) VALUES
 ('hurt.same_fact','false','Queue all copies of one identified mistake. Stop above three distinct faults or one quarter of the inspected days of a game.')
ON CONFLICT DO NOTHING;
