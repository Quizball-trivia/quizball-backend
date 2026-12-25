-- The briefs stay; which order and country they belonged to is lost.
SET LOCAL lock_timeout = '3s';
ALTER TABLE harness.briefs DROP COLUMN IF EXISTS order_id, DROP COLUMN IF EXISTS for_game, DROP COLUMN IF EXISTS market;
UPDATE harness.briefs SET topic = left(topic, 300) WHERE length(topic) > 300;
ALTER TABLE harness.briefs DROP CONSTRAINT IF EXISTS briefs_topic_check;
ALTER TABLE harness.briefs ADD CONSTRAINT briefs_topic_check CHECK (length(topic) <= 300);
