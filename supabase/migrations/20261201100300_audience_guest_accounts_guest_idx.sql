-- migrate:no-transaction
-- Person page and the admin journey: a guest's accounts by guest id (the table is keyed by user_id).
CREATE INDEX CONCURRENTLY IF NOT EXISTS audience_guest_accounts_guest_idx ON audience.guest_accounts (guest_id);
