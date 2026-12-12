-- Auction 2.0: a pack can be kept for one audience.
--
-- Both lists empty = the pack is for everyone (the default). Otherwise a ranked
-- match may draw the pack only when every person at the table belongs to its
-- audience: his country is in audience_countries (ISO 3166-1 alpha-2, as on
-- users.country) OR his language is in audience_languages (as on
-- users.preferred_language).
--
-- Additive only. The game reads these columns through to_jsonb(), so code that
-- ships before this migration has run treats every pack as "for everyone".

ALTER TABLE public.auction_packs
  ADD COLUMN IF NOT EXISTS audience_countries text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS audience_languages text[] NOT NULL DEFAULT '{}';
