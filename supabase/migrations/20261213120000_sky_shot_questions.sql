-- Sky Shot questions: the library HQ edits and days are built from, and what the judge said of typed answers the
-- stored lists did not know. A question's answers can be anything (footballers, clubs, brands, kinds of shot), each
-- with its names in the nine languages and a rarity tier. New, empty tables: the plain index builds block nothing.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS public.sky_shot_questions (
  id text PRIMARY KEY,
  -- draft: being written or checked; ready: may go into a day; dropped: never used again.
  status text NOT NULL DEFAULT 'draft',
  -- Who wrote it: the owner's own list, an agent, or someone in HQ.
  source text NOT NULL DEFAULT 'hq',
  -- {kind, question: {en, ka, …}, rule, open, answers: [{id, name: {en, …}, alt: [...], tier}]}.
  content jsonb NOT NULL,
  -- What the checker (or a person) wants the next reader to know.
  note text NOT NULL DEFAULT '',
  version integer NOT NULL DEFAULT 1,
  -- The order questions entered the library: days take them in it.
  seq bigint GENERATED ALWAYS AS IDENTITY,
  updated_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_sky_shot_questions_id CHECK (id ~ '^[a-z0-9][a-z0-9-]{1,78}[a-z0-9]$'),
  CONSTRAINT chk_sky_shot_questions_status CHECK (status IN ('draft', 'ready', 'dropped')),
  CONSTRAINT chk_sky_shot_questions_source CHECK (source IN ('owner', 'agent', 'hq')),
  CONSTRAINT chk_sky_shot_questions_content CHECK (jsonb_typeof(content) = 'object'),
  CONSTRAINT chk_sky_shot_questions_version CHECK (version > 0)
);
CREATE INDEX IF NOT EXISTS idx_sky_shot_questions_status ON public.sky_shot_questions (status, updated_at DESC);

-- One row per (question, typed answer as compared): the judge is asked once, every later player gets the same
-- verdict at once, and HQ reviews it. `fits` is the verdict in force (HQ may change it).
CREATE TABLE IF NOT EXISTS public.sky_shot_judgements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  question_id text NOT NULL REFERENCES public.sky_shot_questions(id) ON DELETE CASCADE,
  key text NOT NULL,
  -- The answer as the first player typed it.
  typed text NOT NULL,
  fits boolean NOT NULL,
  -- What the judge read the answer as (in English), and the rarity it gave.
  name text,
  tier smallint,
  -- The stored answer it turned out to be (a spelling the list lacked); null for an answer the list does not hold.
  answer_id text,
  -- A question with a finite list: the judge says it fits, the list does not hold it, the player was refused.
  refused boolean NOT NULL DEFAULT false,
  model text NOT NULL,
  asked integer NOT NULL DEFAULT 1,
  -- pending: nobody looked; confirmed: HQ agrees with `fits`; changed: HQ set `fits` itself; merged: now in the list.
  review text NOT NULL DEFAULT 'pending',
  reviewed_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_sky_shot_judgements_key UNIQUE (question_id, key),
  CONSTRAINT chk_sky_shot_judgements_tier CHECK (tier IS NULL OR tier BETWEEN 0 AND 4),
  CONSTRAINT chk_sky_shot_judgements_review CHECK (review IN ('pending', 'confirmed', 'changed', 'merged')),
  CONSTRAINT chk_sky_shot_judgements_asked CHECK (asked > 0)
);
CREATE INDEX IF NOT EXISTS idx_sky_shot_judgements_review ON public.sky_shot_judgements (review, created_at DESC);

-- Days stored before this change hold fact-set prompts the game no longer reads, and their runs name footballer ids.
-- The game was never released (ranked play had not begun): those days and every run of them go; days are built anew
-- from the question library.
DELETE FROM public.sky_shot_runs r USING public.sky_shot_days d WHERE d.day = r.day AND NOT (d.prompts->'prompts'->0 ? 'answers');
DELETE FROM public.sky_shot_days WHERE NOT (prompts->'prompts'->0 ? 'answers');

-- Server-only (RLS without policies, no client grants): answers must never be readable through the Data API.
ALTER TABLE public.sky_shot_questions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sky_shot_judgements ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.sky_shot_questions, public.sky_shot_judgements FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.sky_shot_questions, public.sky_shot_judgements TO service_role;

DROP TRIGGER IF EXISTS set_sky_shot_questions_updated_at ON public.sky_shot_questions;
CREATE TRIGGER set_sky_shot_questions_updated_at
  BEFORE UPDATE ON public.sky_shot_questions
  FOR EACH ROW EXECUTE FUNCTION public.trigger_set_updated_at();

DROP TRIGGER IF EXISTS set_sky_shot_judgements_updated_at ON public.sky_shot_judgements;
CREATE TRIGGER set_sky_shot_judgements_updated_at
  BEFORE UPDATE ON public.sky_shot_judgements
  FOR EACH ROW EXECUTE FUNCTION public.trigger_set_updated_at();
