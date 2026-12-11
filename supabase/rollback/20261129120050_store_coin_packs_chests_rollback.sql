-- Rollback for the Season 3 real-money set: 20261129120000 (chest type), 120010 (refund_clawback log event),
-- 120020 (purchase columns), 120030 (webhook-event table), 120050 (inactive catalogue), 120100 / 120110 (validate).
--
-- Step 1 (always safe, keeps every purchase and what it granted): take the coin packs and bundles off sale. Open
-- Stripe sessions (up to 1 hour) can still be paid and are fulfilled by this backend. Do NOT roll the backend back
-- below this version while any Season 3 purchase can still be paid, refunded or disputed: an older backend cannot
-- fulfil a bundle, never captures (or voids) a reduced-price hold, and acknowledges refunds/disputes without clawing
-- back.
UPDATE public.store_products
SET is_active = false
WHERE (type = 'coin_pack' AND metadata->>'season' = '3') OR type = 'chest';

-- Step 2 (only if NOTHING was ever bought, e.g. a local/staging rehearsal; roll the backend back first):
-- DELETE FROM public.store_products p
--   WHERE ((p.type = 'coin_pack' AND p.metadata->>'season' = '3') OR p.type = 'chest')
--     AND NOT EXISTS (SELECT 1 FROM public.store_purchases sp WHERE sp.product_id = p.id);
-- DROP TABLE IF EXISTS public.store_webhook_events;
-- ALTER TABLE public.store_purchases DROP COLUMN IF EXISTS withdrawal_waiver_at, DROP COLUMN IF EXISTS tier_check,
--   DROP COLUMN IF EXISTS clawback, DROP COLUMN IF EXISTS grant_result, DROP COLUMN IF EXISTS grant_quote;
-- ALTER TABLE public.store_transaction_logs DROP CONSTRAINT IF EXISTS store_transaction_logs_event_type_check;
-- ALTER TABLE public.store_transaction_logs ADD CONSTRAINT store_transaction_logs_event_type_check CHECK (event_type IN (
--   'checkout_session_created', 'checkout_session_failed', 'webhook_received', 'webhook_signature_invalid',
--   'fulfillment_succeeded', 'fulfillment_failed', 'manual_adjustment_succeeded', 'manual_adjustment_failed',
--   'objective_reward_succeeded', 'admin_progression_adjustment', 'leaderboard_reset', 'admin_ticket_window_reset',
--   'admin_account_ban', 'admin_account_unban', 'free_kicks_stake', 'free_kicks_payout', 'guess_the_goal_reward',
--   'road_to_goal_stake', 'road_to_goal_payout', 'trivia_mines_stake', 'trivia_mines_payout', 'trivia_mines_refund',
--   'squad_spin_stake', 'squad_spin_payout', 'squad_spin_refund', 'wl_reward')) NOT VALID;
-- ALTER TABLE public.store_products DROP CONSTRAINT IF EXISTS store_products_type_check;
-- ALTER TABLE public.store_products ADD CONSTRAINT store_products_type_check CHECK (type IN ('coin_pack', 'ticket_pack',
--   'avatar', 'chance_card', 'helpline', 'helpline_pack', 'cosmetic', 'cosmetic_bundle')) NOT VALID;
