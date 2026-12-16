-- Italian campaign quiz pages mirror the other editions: nullable it_* copies of the page fields, with English as
-- the fallback. Nullable columns without a default are a catalog-only change; fail fast instead of queueing behind
-- traffic.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';

ALTER TABLE public.campaign_quizzes
  ADD COLUMN IF NOT EXISTS it_title TEXT,
  ADD COLUMN IF NOT EXISTS it_h1 TEXT,
  ADD COLUMN IF NOT EXISTS it_seo_title TEXT,
  ADD COLUMN IF NOT EXISTS it_meta_description TEXT,
  ADD COLUMN IF NOT EXISTS it_breadcrumb_label TEXT,
  ADD COLUMN IF NOT EXISTS it_lede TEXT,
  ADD COLUMN IF NOT EXISTS it_about_heading TEXT,
  ADD COLUMN IF NOT EXISTS it_about_blocks JSONB,
  ADD COLUMN IF NOT EXISTS it_hero_image_alt TEXT,
  ADD COLUMN IF NOT EXISTS it_og_image_alt TEXT,
  ADD COLUMN IF NOT EXISTS it_score_cta TEXT,
  ADD COLUMN IF NOT EXISTS it_footer_banner_text TEXT,
  ADD COLUMN IF NOT EXISTS it_footer_button_label TEXT;

COMMENT ON COLUMN public.campaign_quizzes.it_about_blocks IS
  'Italian equivalent of about_blocks; source content remains unchanged.';
