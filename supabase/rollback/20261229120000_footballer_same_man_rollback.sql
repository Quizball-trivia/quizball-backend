-- Roll the servers back first: the code of this release cannot load a footballer release without the tables. The code
-- before it never reads them, so nobody waits for these locks.
SET LOCAL lock_timeout = '2s';
DROP FUNCTION IF EXISTS public.freeze_footballer_same_man(integer);
DROP TABLE IF EXISTS public.footballer_same_man, public.footballer_same_man_maps;
