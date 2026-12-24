-- Undo of 20261224130000_content_quality.sql. Only after a server without the quality gate is running.
SET LOCAL lock_timeout = '5s';
DROP TABLE IF EXISTS public.content_quality;
