-- Rollback for 20261205200000_season3_item_names_i18n.sql: intentionally a no-op. The migration only added translated
-- names (product copy) to existing store_products rows; English names, prices, contents and every other column are
-- untouched, and an older application reads the extra languages as before (it picks the viewer's language, else
-- English). Removing them would put the English-only names back on non-English screens and could drop translations
-- that other changes have since relied on, so nothing is reverted here.
-- To correct a single name, UPDATE that row's `name` with jsonb_set in a new forward migration.
SELECT 1;
