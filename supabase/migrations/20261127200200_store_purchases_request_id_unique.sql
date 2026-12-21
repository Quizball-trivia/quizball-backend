-- One purchase per (user, request id): the backstop for the purchase-intent replay (20261127200000).
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_store_purchases_user_request
  ON public.store_purchases (user_id, request_id)
  WHERE request_id IS NOT NULL;
