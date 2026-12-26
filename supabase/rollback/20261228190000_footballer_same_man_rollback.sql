-- Roll the servers back first: the code of this release cannot load a footballer release without the table.
DROP TRIGGER IF EXISTS footballer_same_man_frozen ON public.wordgame_releases;
DROP TRIGGER IF EXISTS footballer_same_man_frozen ON public.wordgame_ru_versions;
DROP TRIGGER IF EXISTS footballer_same_man_frozen ON public.wordgame_el_versions;
DROP TRIGGER IF EXISTS footballer_same_man_frozen ON public.wordgame_ar_versions;
DROP FUNCTION IF EXISTS public.footballer_same_man_frozen();
DROP FUNCTION IF EXISTS public.freeze_footballer_same_man(text, text);
DROP TABLE IF EXISTS public.footballer_same_man, public.footballer_same_man_maps;
