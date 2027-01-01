-- Reads the bank once (some 50,000 rows). SHARE UPDATE EXCLUSIVE on public.questions: players read and the line writes meanwhile.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE public.questions VALIDATE CONSTRAINT questions_visibility_check;
ALTER TABLE public.questions VALIDATE CONSTRAINT questions_local_never_ranked;
