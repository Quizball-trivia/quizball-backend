-- Season 3 badges, earned titles and stamped frames (docs/season3/BADGES-TITLES-FRAMES-BUILD-PLAN.md §2 M1,
-- IDENTITY-AND-COLLECTION.md). New, empty tables plus new nullable/defaulted loadout columns: nothing reads or writes
-- them while SEASON3_BADGES_ENABLED is off. Private: RLS on, no client grants; only the server reads and writes them.
-- Rollback: supabase/rollback/20261201100000_badges_core_rollback.sql
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- One entitlement per (user, badge, scope); the grade is a column that only rises (history below). scope_key: '' for
-- lifetime badges, 'zone_match:<categoryId>', 'game:<gameKey>', 'S<seasonId>', 'topfan:<game>:<yyyy-mm>'.
CREATE TABLE IF NOT EXISTS public.badge_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  badge_key text NOT NULL,
  scope_key text NOT NULL DEFAULT '',
  grade smallint NOT NULL,
  rule_version integer NOT NULL,
  first_source_ref text,
  -- Aggregates only (counts, best run), never a question or an answer.
  evidence jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  granted_at timestamptz NOT NULL DEFAULT now(),
  -- Last grade change (a grade-up is "new" again for the unlock strip and the cabinet dot).
  graded_at timestamptz NOT NULL DEFAULT now(),
  seen_at timestamptz,
  revoked_at timestamptz,
  revoked_reason text,
  valid_from timestamptz,
  valid_until timestamptz,
  CONSTRAINT uq_badge_grants UNIQUE (user_id, badge_key, scope_key),
  CONSTRAINT chk_badge_grants_grade CHECK (grade BETWEEN 1 AND 10),
  CONSTRAINT chk_badge_grants_key CHECK (char_length(badge_key) BETWEEN 1 AND 64 AND char_length(scope_key) <= 128)
);
CREATE INDEX IF NOT EXISTS idx_badge_grants_user_graded ON public.badge_grants (user_id, graded_at DESC);
ALTER TABLE public.badge_grants ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.badge_grants FROM PUBLIC, anon, authenticated;

CREATE TABLE IF NOT EXISTS public.badge_grade_history (
  grant_id uuid NOT NULL REFERENCES public.badge_grants(id) ON DELETE CASCADE,
  grade smallint NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  source_ref text,
  PRIMARY KEY (grant_id, grade)
);
ALTER TABLE public.badge_grade_history ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.badge_grade_history FROM PUBLIC, anon, authenticated;

-- Per user, badge and scope: what the fact projectors have counted (feats: count; Specialist: answered = questions
-- faced, correct). Updated with INSERT … ON CONFLICT … RETURNING so two matches crossing one threshold serialize here.
CREATE TABLE IF NOT EXISTS public.badge_counters (
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  badge_key text NOT NULL,
  scope_key text NOT NULL DEFAULT '',
  count integer NOT NULL DEFAULT 0,
  answered integer NOT NULL DEFAULT 0,
  correct integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, badge_key, scope_key),
  CONSTRAINT chk_badge_counters CHECK (count >= 0 AND answered >= 0 AND correct >= 0 AND correct <= answered)
);
ALTER TABLE public.badge_counters ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.badge_counters FROM PUBLIC, anon, authenticated;

-- A fact is counted once: inserted before its counter moves; a conflict means a retry, which then changes nothing.
CREATE TABLE IF NOT EXISTS public.badge_facts (
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  badge_key text NOT NULL,
  scope_key text NOT NULL DEFAULT '',
  source_ref text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, badge_key, scope_key, source_ref)
);
ALTER TABLE public.badge_facts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.badge_facts FROM PUBLIC, anon, authenticated;

-- A completed room match whose badge facts were recorded (or that had none). The sweep covers every completed match
-- without one, with no age cutoff.
CREATE TABLE IF NOT EXISTS public.badge_match_receipts (
  match_id uuid PRIMARY KEY,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  feat_rule_version integer NOT NULL
);
ALTER TABLE public.badge_match_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.badge_match_receipts FROM PUBLIC, anon, authenticated;

-- The legacy achievements a player was shown as unlocked, frozen before the Season 3 ranked reset changes the inputs
-- they were computed from. original_unlocked_at is never invented (NULL = "Legacy record").
CREATE TABLE IF NOT EXISTS public.legacy_badge_snapshot (
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  achievement_id text NOT NULL,
  original_unlocked_at timestamptz,
  captured_at timestamptz NOT NULL DEFAULT now(),
  source text NOT NULL,
  PRIMARY KEY (user_id, achievement_id),
  CONSTRAINT chk_legacy_badge_snapshot_source CHECK (source IN ('stored', 'computed'))
);
ALTER TABLE public.legacy_badge_snapshot ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.legacy_badge_snapshot FROM PUBLIC, anon, authenticated;

-- When projection was last switched on: matches that ended while it was off are never credited later (the sweep reads
-- only matches ended after this). Renewed by the sweep's heartbeat; a heartbeat older than 10 minutes means it was off.
CREATE TABLE IF NOT EXISTS public.badge_activation (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  activated_at timestamptz NOT NULL DEFAULT now(),
  heartbeat_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.badge_activation ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.badge_activation FROM PUBLIC, anon, authenticated;

-- Mastery and All-Rounder read distinct (game, local day) per member from the rewards ledger.
CREATE INDEX IF NOT EXISTS idx_reward_finishes_user_game_day ON public.reward_finishes (user_id, game_key, local_day);

-- The cabinet's "seen" marks for badges that are not grants (legacy:<id>, event:<uuid>); grants carry seen_at.
-- Separate from event_awards.seen_at, which drives the event ceremony.
CREATE TABLE IF NOT EXISTS public.badge_seen (
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  ref text NOT NULL,
  seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, ref)
);
ALTER TABLE public.badge_seen ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.badge_seen FROM PUBLIC, anon, authenticated;

-- The profile loadout grows the identity slots. title_id + title_ref: an earned title and the exact record it comes
-- from (grant:<uuid> | legacy:<achievementId> | event:<uuid>), owner-bound. pinned_badges: up to 3 refs in order (pin 1
-- shows on match cards); NULL = never chosen (Debut is pinned by default until the player picks). frame_item: the equipped frame's item id as written by the loadout (the frame itself stays in
-- users.avatar_customization.frame, which every surface already carries). frame_stamp_ref: wlreceipt:<uuid> | grant:<uuid>.
-- featured_sticker: reserved for the album (Panini), unused.
ALTER TABLE public.user_profile_loadouts
  ADD COLUMN IF NOT EXISTS title_id text,
  ADD COLUMN IF NOT EXISTS title_ref text,
  ADD COLUMN IF NOT EXISTS pinned_badges text[],
  ADD COLUMN IF NOT EXISTS frame_item text,
  ADD COLUMN IF NOT EXISTS frame_stamp_ref text,
  ADD COLUMN IF NOT EXISTS featured_sticker text;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_user_profile_loadouts_pins') THEN
    ALTER TABLE public.user_profile_loadouts
      ADD CONSTRAINT chk_user_profile_loadouts_pins CHECK (pinned_badges IS NULL OR cardinality(pinned_badges) <= 3) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_user_profile_loadouts_title') THEN
    ALTER TABLE public.user_profile_loadouts
      ADD CONSTRAINT chk_user_profile_loadouts_title CHECK ((title_id IS NULL) = (title_ref IS NULL)) NOT VALID;
  END IF;
END $$;
