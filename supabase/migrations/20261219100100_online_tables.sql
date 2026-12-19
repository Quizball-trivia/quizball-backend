-- Unranked online tables (Football Treble: four seats, computer players fill the empty ones, coins for the top places).
-- One row per table, written in the transaction that seats it: who sat where and which seats are computer players
-- (read when the ready gate closes), the bots' reservation keys (released when the table ends), and the coins per place.
-- A receipt per paid seat makes the payout exactly-once. Server-only: never readable through the API.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS public.room_online_tables (
  match_id uuid PRIMARY KEY REFERENCES public.room_matches(id) ON DELETE CASCADE,
  game text NOT NULL,
  -- [{ "userId": uuid, "kind": "user" | "guest" | "bot", "botSkill": number | null }]
  seats jsonb NOT NULL,
  reservation_keys uuid[] NOT NULL DEFAULT '{}',
  rewards integer[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT room_online_tables_seats_array CHECK (jsonb_typeof(seats) = 'array')
);
CREATE INDEX IF NOT EXISTS room_online_tables_reservation_keys_idx ON public.room_online_tables USING gin (reservation_keys);

CREATE TABLE IF NOT EXISTS public.room_online_payouts (
  match_id uuid NOT NULL REFERENCES public.room_online_tables(match_id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  place integer NOT NULL,
  coins integer NOT NULL CHECK (coins >= 0),
  -- The coins due by place before the day's allowance (the receipt says why fewer were paid).
  due integer NOT NULL CHECK (due >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (match_id, user_id)
);
CREATE INDEX IF NOT EXISTS room_online_payouts_user_day_idx ON public.room_online_payouts (user_id, created_at);

ALTER TABLE public.room_online_tables ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.room_online_tables FROM PUBLIC, anon, authenticated;
ALTER TABLE public.room_online_payouts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.room_online_payouts FROM PUBLIC, anon, authenticated;
