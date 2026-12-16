-- Validates the store_products type CHECK swapped NOT VALID in 20261216170000 (no lock on writes while it scans).
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

ALTER TABLE public.store_products VALIDATE CONSTRAINT store_products_type_check;
