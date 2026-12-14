-- Show nights can play Sky Shot questions (typed, many right answers, points by rarity).
ALTER TABLE public.wl_questions DROP CONSTRAINT IF EXISTS wl_questions_kind_check;
ALTER TABLE public.wl_questions ADD CONSTRAINT wl_questions_kind_check CHECK (kind IN (
  'true_false', 'higher_lower', 'mcq', 'career_path', 'who_am_i', 'money_drop', 'put_in_order', 'sky_shot'
));
