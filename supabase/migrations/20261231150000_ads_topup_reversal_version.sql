-- QuizBall Ads: refunds and disputes on a card top-up are read from Stripe outside the transaction that applies them.
-- `reversal_version` goes up every time such a read is applied (or a refund arrives before the top-up is credited), so
-- a read that began before another one was applied is recognised as old and made again. Safe to run again.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE ads.topups ADD COLUMN IF NOT EXISTS reversal_version integer NOT NULL DEFAULT 0;
