-- What each market sees more or less of, set by the team in HQ.
--
-- A game that offers categories at random (Kick Off's ban screen first) weighs them by these levels for the players of
-- the match: both players' markets count equally. No row = normal, so an empty table changes nothing.
--   market  a code of public.markets, or 'other' for players whose country belongs to none
--   scope   'category' (key = the category's id) or 'tag' (key = a tag of the game's own questions)
CREATE TABLE public.market_mix (
  market     text NOT NULL CHECK (market ~ '^[a-z]{2,8}$'),
  game       text NOT NULL CHECK (length(game) BETWEEN 1 AND 40),
  scope      text NOT NULL CHECK (scope IN ('category', 'tag')),
  key        text NOT NULL CHECK (length(key) BETWEEN 1 AND 80),
  level      text NOT NULL CHECK (level IN ('never', 'less', 'more', 'most')),
  set_by     text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (market, game, scope, key)
);
ALTER TABLE public.market_mix ENABLE ROW LEVEL SECURITY;

COMMENT ON TABLE public.market_mix IS
  'Per market and game: categories (or question tags) offered more, less or never. No row = normal.';

-- More markets, so what players see can be set for them too (two thirds of Kick Off's players were in none). No content
-- names them, so nothing changes for these players until the team sets something.
INSERT INTO public.markets (code, name, countries)
SELECT v.code, v.name, v.countries
FROM (VALUES
  ('us',    'USA and Canada',          ARRAY['US', 'CA']),
  ('in',    'India',                   ARRAY['IN']),
  ('arab',  'Arab countries',          ARRAY['EG', 'SA', 'AE', 'QA', 'KW', 'BH', 'OM', 'YE', 'IQ', 'JO', 'LB', 'SY', 'PS', 'MA', 'DZ', 'TN', 'LY', 'SD', 'MR']),
  ('latam', 'Rest of Latin America',   ARRAY['MX', 'CL', 'CO', 'PE', 'EC', 'UY', 'PY', 'BO', 'VE', 'CR', 'PA', 'GT', 'HN', 'SV', 'NI', 'DO', 'CU', 'PR']),
  ('de',    'Germany and Austria',     ARRAY['DE', 'AT']),
  ('fr',    'France',                  ARRAY['FR']),
  ('it',    'Italy',                   ARRAY['IT']),
  ('pt',    'Portugal',                ARRAY['PT']),
  ('nl',    'Netherlands and Belgium', ARRAY['NL', 'BE']),
  ('nord',  'Nordic countries',        ARRAY['SE', 'NO', 'DK', 'FI', 'IS']),
  ('gr',    'Greece and Cyprus',       ARRAY['GR', 'CY']),
  ('id',    'Indonesia',               ARRAY['ID'])
) AS v(code, name, countries)
WHERE NOT EXISTS (SELECT 1 FROM public.markets m WHERE m.code = v.code OR m.countries && v.countries);

-- The question agents fill what a country sees more of before the rest, as they do what the team boosted.
CREATE OR REPLACE FUNCTION harness.kick_off_first() RETURNS SETOF uuid
LANGUAGE sql STABLE
SET search_path = public, harness, pg_temp
AS $$
  SELECT s.category_id FROM harness.steering s WHERE s.priority = 'boost'
  UNION
  SELECT c.id FROM public.market_mix m JOIN public.categories c ON c.id::text = m.key
   WHERE m.game = 'zone_match' AND m.scope = 'category' AND m.level IN ('more', 'most')
$$;
REVOKE ALL ON FUNCTION harness.kick_off_first() FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION harness.kick_off_first() TO service_role';
    EXECUTE 'GRANT SELECT ON public.market_mix TO service_role';
  END IF;
END $$;
