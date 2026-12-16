-- Sandbox billing only. No live Stripe objects or card details are stored.
CREATE TABLE IF NOT EXISTS public.premium_test_subscriptions (
  user_id uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  attempt uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  plan text NOT NULL CHECK (plan IN ('month','year')),
  checkout_id text UNIQUE,
  subscription_id text UNIQUE,
  state text NOT NULL DEFAULT 'pending',
  paid_until timestamptz,
  cancel_at_end boolean NOT NULL DEFAULT false,
  revision bigint NOT NULL DEFAULT 0,
  checked_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS public.premium_test_passes (
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  season integer NOT NULL,
  PRIMARY KEY (user_id, season)
);
-- A zero-cost entry records an exemption so a later cancellation cannot mint a ticket.
CREATE TABLE IF NOT EXISTS public.ranked_ticket_entries (
  game text NOT NULL CHECK (game IN ('kickoff','auction','grid')),
  entry_id text NOT NULL,
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  charged boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  refunded_at timestamptz,
  PRIMARY KEY (game, entry_id, user_id)
);
ALTER TABLE public.premium_test_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.premium_test_passes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ranked_ticket_entries ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.premium_test_subscriptions, public.premium_test_passes, public.ranked_ticket_entries FROM PUBLIC, anon, authenticated;
