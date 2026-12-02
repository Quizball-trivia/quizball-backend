-- store_webhook_events: Stripe event ids already applied, written in the same transaction as their effect (Season 3
-- real-money set 20261129120000..120110).
CREATE TABLE IF NOT EXISTS public.store_webhook_events (
  event_id text PRIMARY KEY CHECK (char_length(event_id) BETWEEN 1 AND 255),
  event_type text NOT NULL,
  object_id text,
  processed_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.store_webhook_events ENABLE ROW LEVEL SECURITY;
