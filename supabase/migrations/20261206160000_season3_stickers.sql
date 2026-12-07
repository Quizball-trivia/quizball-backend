-- Season 3 stickers (docs/season3/STICKERS-AND-HONOURS.md §0; rules in src/modules/stickers/stickers.rules.ts):
-- sticker_defs: the album's stickers, loaded per environment by scripts/seed-stickers.ts (never in a migration);
-- user_stickers: copies each member holds; sticker_grants: every pack, loose sticker and swap, one row per source and
-- its own reference (a retried finish, rank sweep or purchase never grants twice); sticker_drop_state: the drop's run.
-- New, empty tables. Private: RLS on, no client grants.
-- Rollback: supabase/rollback/20261206160000_season3_stickers_rollback.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS public.sticker_defs (
  id text PRIMARY KEY,
  album smallint NOT NULL,
  code text NOT NULL,
  page_key text NOT NULL,
  page_order smallint NOT NULL,
  slot smallint NOT NULL,
  finish text NOT NULL,
  page_name jsonb NOT NULL DEFAULT '{}'::jsonb,
  name jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- A picture URL, or a placeholder drawing's kind until the art exists.
  art text,
  accent text,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_sticker_defs_finish CHECK (finish IN ('base', 'shiny', 'extra')),
  CONSTRAINT uq_sticker_defs_slot UNIQUE (album, page_key, slot, finish)
);
CREATE INDEX IF NOT EXISTS idx_sticker_defs_album ON public.sticker_defs (album) WHERE is_active;
ALTER TABLE public.sticker_defs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.sticker_defs FROM PUBLIC, anon, authenticated;

CREATE TABLE IF NOT EXISTS public.user_stickers (
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  sticker_id text NOT NULL REFERENCES public.sticker_defs(id),
  copies integer NOT NULL,
  first_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, sticker_id),
  CONSTRAINT chk_user_stickers_copies CHECK (copies >= 0)
);
CREATE INDEX IF NOT EXISTS idx_user_stickers_sticker ON public.user_stickers (sticker_id);
ALTER TABLE public.user_stickers ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.user_stickers FROM PUBLIC, anon, authenticated;

CREATE TABLE IF NOT EXISTS public.sticker_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  album smallint NOT NULL,
  kind text NOT NULL,
  source text NOT NULL,
  source_ref text NOT NULL,
  -- [{id, isNew}] once opened (a loose sticker and a swap are opened when granted).
  contents jsonb,
  coins_spent integer NOT NULL DEFAULT 0,
  -- What a swap handed in ({spent: {sticker id: copies}}), so a retried swap answers the same.
  receipt jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  opened_at timestamptz,
  seen_at timestamptz,
  CONSTRAINT chk_sticker_grants_kind CHECK (kind IN ('pack', 'single', 'swap')),
  CONSTRAINT chk_sticker_grants_source CHECK (source IN ('buy', 'tier', 'road', 'welcome', 'drop', 'swap')),
  CONSTRAINT chk_sticker_grants_opened CHECK ((opened_at IS NULL) = (contents IS NULL)),
  -- Only a pack waits to be opened; a loose sticker and a swap are opened when granted.
  CONSTRAINT chk_sticker_grants_unopened_pack CHECK (kind = 'pack' OR opened_at IS NOT NULL),
  CONSTRAINT chk_sticker_grants_coins CHECK (coins_spent >= 0),
  CONSTRAINT uq_sticker_grants_ref UNIQUE (user_id, source, source_ref)
);
CREATE INDEX IF NOT EXISTS idx_sticker_grants_unopened ON public.sticker_grants (user_id, created_at) WHERE opened_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_sticker_grants_unseen ON public.sticker_grants (user_id, created_at) WHERE seen_at IS NULL AND source IN ('drop', 'tier', 'road');
ALTER TABLE public.sticker_grants ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.sticker_grants FROM PUBLIC, anon, authenticated;

CREATE TABLE IF NOT EXISTS public.sticker_drop_state (
  user_id uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  dry integer NOT NULL DEFAULT 0,
  run integer NOT NULL DEFAULT 0,
  local_day date,
  drops_today integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_sticker_drop_state_counts CHECK (dry >= 0 AND run >= 0 AND drops_today >= 0)
);
ALTER TABLE public.sticker_drop_state ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.sticker_drop_state FROM PUBLIC, anon, authenticated;
