-- Changes of the Squad Spin answer lists, kept so that each can be priced once and taken out again.
-- Longer lists make spins easier; the daily price is measured over 30 days and would follow weeks later. hit_lift_bp corrects
-- the answers given before the change (points of accuracy per tier), price_lift_bp is what the price needs on top so a stake
-- pays out as before. No row: prices as they always were.
CREATE TABLE public.squad_spin_list_loads (
  version text PRIMARY KEY,
  plan text NOT NULL CHECK (plan ~ '^[0-9a-f]{64}$'),
  nightly boolean NOT NULL DEFAULT false,
  loaded_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  undone_at timestamptz,
  hit_lift_bp jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(hit_lift_bp) = 'object'),
  price_lift_bp jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(price_lift_bp) = 'object'),
  combos integer NOT NULL CHECK (combos >= 0),
  answers integer NOT NULL CHECK (answers >= 0),
  men integer NOT NULL CHECK (men >= 0)
);
-- The same plan is in (and priced) once, however often its load is started.
CREATE UNIQUE INDEX uq_squad_spin_list_loads_live_plan ON public.squad_spin_list_loads (plan) WHERE undone_at IS NULL;

-- What a load added to which spin: the undo takes exactly this out.
CREATE TABLE public.squad_spin_list_changes (
  version text NOT NULL REFERENCES public.squad_spin_list_loads(version) ON DELETE RESTRICT,
  combo_id uuid NOT NULL,
  added uuid[] NOT NULL CHECK (cardinality(added) >= 1),
  undone_at timestamptz,
  PRIMARY KEY (version, combo_id)
);

-- An open row stops the nightly load, whichever machine it runs on.
CREATE TABLE public.squad_spin_list_stops (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  reason text NOT NULL,
  stopped_at timestamptz NOT NULL DEFAULT now(),
  lifted_at timestamptz
);

ALTER TABLE public.squad_spin_list_loads ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.squad_spin_list_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.squad_spin_list_stops ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.squad_spin_list_loads, public.squad_spin_list_changes, public.squad_spin_list_stops FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.squad_spin_list_loads, public.squad_spin_list_changes, public.squad_spin_list_stops TO service_role;
