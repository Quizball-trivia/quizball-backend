-- Keep sandbox history out of the live entitlement path even if the same user exists in both.
CREATE TABLE public.premium_subscriptions (
  LIKE public.premium_test_subscriptions INCLUDING ALL,
  FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE,
  CHECK (checkout_id IS NULL OR checkout_id LIKE 'cs\_live\_%')
);
ALTER TABLE public.premium_subscriptions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.premium_subscriptions FROM PUBLIC, anon, authenticated;
