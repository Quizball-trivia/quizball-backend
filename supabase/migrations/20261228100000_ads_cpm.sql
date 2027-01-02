-- QuizBall Ads, CPM pricing: a campaign is a budget spent at a public price per 1,000 viewable impressions over a
-- flight (first day to last day), instead of flat weekly slots. It is charged for what was counted and the unspent
-- budget goes back. Amends 20261227100000_ads_manager.sql; safe to run again.
--
--   campaigns.price_cents      now the budget (the amount held when the campaign is sent)
--   campaigns.spent_cents      new: what was charged (final once settled, refreshed while it runs)
--   bookings                   one row per cell (line × market): price_cents = the cell's budget, cpm_cents = the CPM
--                              locked when it was sent, planned_impressions = what it is expected to deliver
--   placements.rates           read as CPMs (same numbers)
--   settings                   `shares` goes; `loop`, `pricing` are rewritten; `pacing` is new
--
-- Unused from now on, kept in place: campaigns.weeks, campaigns.promise_impressions, campaigns.paused_seconds,
-- campaign_lines.slots (always 1), bookings.week_start (NULL), bookings.units (1), placements.capacity, and the ledger
-- kind `shortfall_credit` (history only).
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE ads.campaigns ADD COLUMN IF NOT EXISTS spent_cents integer NOT NULL DEFAULT 0 CHECK (spent_cents >= 0);

ALTER TABLE ads.bookings ALTER COLUMN week_start DROP NOT NULL;
ALTER TABLE ads.bookings ALTER COLUMN units SET DEFAULT 1;
ALTER TABLE ads.bookings ADD COLUMN IF NOT EXISTS cpm_cents integer NOT NULL DEFAULT 0 CHECK (cpm_cents >= 0);
ALTER TABLE ads.bookings ADD COLUMN IF NOT EXISTS planned_impressions integer NOT NULL DEFAULT 0 CHECK (planned_impressions >= 0);

-- Orders sent under the weekly model had one row per line × market × week. Fold them into one row per cell that keeps
-- the whole amount. They have no CPM (0), so they are never shown or charged: when such an order ends, its whole hold
-- goes back. A flat order that already finished was charged its full price.
UPDATE ads.bookings b SET price_cents = w.total, week_start = NULL, units = 1
  FROM (
    SELECT line_id, market, (array_agg(id ORDER BY week_start, id))[1] AS keep, sum(price_cents)::int AS total
      FROM ads.bookings WHERE week_start IS NOT NULL GROUP BY line_id, market
  ) w
 WHERE b.id = w.keep;
DELETE FROM ads.bookings WHERE week_start IS NOT NULL;
UPDATE ads.campaigns SET spent_cents = price_cents
 WHERE status = 'done' AND settled_at IS NOT NULL AND spent_cents = 0 AND cardinality(weeks) > 0;

DROP INDEX IF EXISTS ads.ads_bookings_slot_idx;
DROP INDEX IF EXISTS ads.ads_bookings_week_idx;
CREATE UNIQUE INDEX IF NOT EXISTS ads_bookings_cell_uidx ON ads.bookings (line_id, market);
-- What other campaigns plan to take from a placement in a market.
CREATE INDEX IF NOT EXISTS ads_bookings_cell_idx ON ads.bookings (placement_id, market);

COMMENT ON COLUMN ads.campaigns.price_cents IS 'The budget: held when the campaign is sent';
COMMENT ON COLUMN ads.campaigns.spent_cents IS 'Charged: delivered impressions at each cell''s locked CPM, capped by the cell budget';
COMMENT ON COLUMN ads.bookings.price_cents IS 'The cell''s part of the campaign budget';
COMMENT ON COLUMN ads.bookings.cpm_cents IS 'Cents per 1,000 viewable impressions, locked when the campaign was sent';
COMMENT ON COLUMN ads.placements.rates IS 'CPM in cents (per 1,000 viewable impressions) for tier A, B, C markets';

-- ── settings ───────────────────────────────────────────────────────────────
-- Rows still in the weekly shape are rewritten; rows already in the new shape (staff may have edited them) are kept.
DELETE FROM ads.settings WHERE key = 'shares';
UPDATE ads.settings SET value = '{"slots": 8, "seconds": 6, "sponsorSlots": 6}', updated_at = now()
 WHERE key = 'loop' AND NOT coalesce(value ? 'sponsorSlots', false);
UPDATE ads.settings SET value = '{"minBudgetCents": 5000, "maxBudgetCents": 5000000, "minDays": 3, "maxDays": 56, "leadDays": 2, "horizonDays": 90}', updated_at = now()
 WHERE key = 'pricing' AND NOT coalesce(value ? 'minBudgetCents', false);
INSERT INTO ads.settings (key, value) VALUES
  ('loop',    '{"slots": 8, "seconds": 6, "sponsorSlots": 6}'),
  ('pricing', '{"minBudgetCents": 5000, "maxBudgetCents": 5000000, "minDays": 3, "maxDays": 56, "leadDays": 2, "horizonDays": 90}'),
  ('pacing',  '{"headroom": 1.15, "sellableShare": 0.85, "minChance": 0.02}')
ON CONFLICT (key) DO NOTHING;

-- ── server-only (no new tables; said again so the file stands on its own) ──
ALTER TABLE ads.campaigns ENABLE ROW LEVEL SECURITY;
ALTER TABLE ads.bookings  ENABLE ROW LEVEL SECURITY;
ALTER TABLE ads.settings  ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON SCHEMA ads FROM PUBLIC, anon, authenticated;
REVOKE ALL ON ALL TABLES IN SCHEMA ads FROM PUBLIC, anon, authenticated;
