-- Season 3 real-money purchases (set 20261129120000..120110; own file: only the store_purchases lock).
-- grant_quote: what a checkout will grant, fixed when the session is created (its hash is in the Stripe session
-- metadata): price tier and price, coins, bundle items (the picked option included), bundle items already owned paid
-- as coins. grant_result: what the webhook actually granted. clawback: what a refund or dispute took back (a won
-- dispute restores exactly this). tier_check: a reduced-price checkout only authorizes the card; the webhook captures
-- it for a card from a reduced-price country or voids it, and records which and the card's country here.
-- withdrawal_waiver_at: when the buyer paid on Stripe's page under the line asking for immediate delivery and
-- acknowledging the loss of the 14-day withdrawal right (set when the payment is granted).
ALTER TABLE public.store_purchases
  ADD COLUMN IF NOT EXISTS grant_quote jsonb,
  ADD COLUMN IF NOT EXISTS grant_result jsonb,
  ADD COLUMN IF NOT EXISTS clawback jsonb,
  ADD COLUMN IF NOT EXISTS tier_check jsonb,
  ADD COLUMN IF NOT EXISTS withdrawal_waiver_at timestamptz;
