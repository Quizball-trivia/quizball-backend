-- QuizBall Ads: companies ("advertisers") book sponsor placements by market and week at flat prices,
-- pay from a prepaid balance (cash + promotional credit) and read a delivery report.
--
-- Written only by the backend (src/modules/ads). Like `analytics` and `harness`, nothing here is exposed to
-- anon/authenticated: RLS is on with no policies and every privilege is revoked.
--
--   markets, placements, settings   the rate card and its knobs (seeded below; staff edit them in the CMS)
--   advertisers, members, member_invites, invites
--   creatives, campaigns, campaign_lines, bookings
--   ledger, topups                  money: a balance is the sum of ledger rows, never a stored number
--   delivery, impression_keys, viewers   what the game reported
--   leads, proposals                custom work sold by hand
--
-- Money is integer US cents. Weeks are identified by their Monday.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE SCHEMA IF NOT EXISTS ads;

-- ── rate card ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ads.markets (
  code     text PRIMARY KEY CHECK (code ~ '^[a-z]{2,3}$'),
  iso      char(2) UNIQUE,                       -- NULL for `row` = every other country
  name     text NOT NULL,
  tier     smallint NOT NULL CHECK (tier BETWEEN 0 AND 2),   -- 0 = A, 1 = B, 2 = C
  enabled  boolean NOT NULL DEFAULT true,
  sort     integer NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS ads.placements (
  id        text PRIMARY KEY CHECK (id ~ '^[a-z]{2,16}$'),
  name      text NOT NULL,
  kind      text NOT NULL CHECK (kind IN ('board', 'card', 'custom')),
  mode      text NOT NULL CHECK (mode IN ('self', 'assist')),
  capacity  smallint NOT NULL CHECK (capacity BETWEEN 1 AND 64),
  base      text NOT NULL CHECK (base IN ('board', 'queue', 'result', 'daily', 'home', 'kickoff')),
  coverage  numeric NOT NULL CHECK (coverage > 0 AND coverage <= 1),
  rates     integer[] NOT NULL CHECK (array_length(rates, 1) = 3 AND 0 <= ALL (rates)),  -- cents per 1,000 weekly impressions, tier A/B/C
  freq      numeric NOT NULL CHECK (freq > 0),
  enabled   boolean NOT NULL DEFAULT true,
  sort      integer NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS ads.settings (
  key         text PRIMARY KEY,
  value       jsonb,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  uuid REFERENCES public.users(id) ON DELETE SET NULL
);

-- ── advertisers ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ads.invites (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug           text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,78}[a-z0-9]$'),
  company        text NOT NULL CHECK (char_length(company) BETWEEN 1 AND 120),
  market         text NOT NULL REFERENCES ads.markets(code),
  credit_cents   integer NOT NULL CHECK (credit_cents BETWEEN 0 AND 10000000),
  brand          jsonb NOT NULL DEFAULT '{}',
  created_by     uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  opened_at      timestamptz,
  advertiser_id  uuid                                    -- set once, when a company signs up through the link
);

CREATE TABLE IF NOT EXISTS ads.advertisers (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name               text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  country            char(2),
  industry           text NOT NULL CHECK (char_length(industry) BETWEEN 1 AND 40),
  website            text,
  tax_id             text,
  status             text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'blocked')),
  invite_id          uuid UNIQUE REFERENCES ads.invites(id) ON DELETE SET NULL,
  credit_expires_on  date,
  match_used_cents   integer NOT NULL DEFAULT 0 CHECK (match_used_cents >= 0),
  created_by         uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  verified_at        timestamptz,
  verified_by        uuid REFERENCES public.users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS ads_advertisers_created_by_idx ON ads.advertisers (created_by);
CREATE INDEX IF NOT EXISTS ads_advertisers_credit_expiry_idx ON ads.advertisers (credit_expires_on) WHERE credit_expires_on IS NOT NULL;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ads_invites_advertiser_fk') THEN
    ALTER TABLE ads.invites ADD CONSTRAINT ads_invites_advertiser_fk
      FOREIGN KEY (advertiser_id) REFERENCES ads.advertisers(id) ON DELETE SET NULL;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS ads.members (
  advertiser_id  uuid NOT NULL REFERENCES ads.advertisers(id) ON DELETE CASCADE,
  user_id        uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  role           text NOT NULL CHECK (role IN ('owner', 'manager', 'creative', 'billing', 'viewer')),
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (advertiser_id, user_id)
);
CREATE INDEX IF NOT EXISTS ads_members_user_idx ON ads.members (user_id);

CREATE TABLE IF NOT EXISTS ads.member_invites (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  advertiser_id  uuid NOT NULL REFERENCES ads.advertisers(id) ON DELETE CASCADE,
  email          text NOT NULL CHECK (email = lower(email) AND char_length(email) BETWEEN 3 AND 254),
  role           text NOT NULL CHECK (role IN ('owner', 'manager', 'creative', 'billing', 'viewer')),
  token_hash     text NOT NULL UNIQUE,
  expires_at     timestamptz NOT NULL,
  accepted_at    timestamptz,
  created_by     uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ads_member_invites_advertiser_idx ON ads.member_invites (advertiser_id);

-- ── creatives and campaigns ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ads.creatives (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  advertiser_id  uuid NOT NULL REFERENCES ads.advertisers(id) ON DELETE CASCADE,
  name           text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  spec           jsonb NOT NULL DEFAULT '{}',    -- {text, line, bg, fg}
  image_path     text,                           -- storage path of an uploaded finished board/logo
  status         text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'review', 'approved', 'rejected')),
  review_note    text,
  created_by     uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ads_creatives_advertiser_idx ON ads.creatives (advertiser_id, created_at DESC);

CREATE TABLE IF NOT EXISTS ads.campaigns (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  advertiser_id        uuid NOT NULL REFERENCES ads.advertisers(id) ON DELETE CASCADE,
  name                 text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  goal                 text NOT NULL DEFAULT 'seen' CHECK (goal IN ('seen', 'moment', 'visit')),
  status               text NOT NULL DEFAULT 'draft'
                       CHECK (status IN ('draft', 'review', 'scheduled', 'running', 'paused', 'done', 'rejected', 'cancelled')),
  creative_id          uuid REFERENCES ads.creatives(id) ON DELETE SET NULL,
  card                 jsonb NOT NULL DEFAULT '{}',   -- {headline, line, code, url}
  markets              text[] NOT NULL DEFAULT '{}',
  weeks                date[] NOT NULL DEFAULT '{}',  -- Mondays
  starts_on            date,                          -- NULL while a draft has no weeks
  ends_on              date,
  price_cents          integer NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
  credit_cents         integer NOT NULL DEFAULT 0 CHECK (credit_cents >= 0),   -- part of the price held from credit
  cash_cents           integer NOT NULL DEFAULT 0 CHECK (cash_cents >= 0),     -- part of the price held from cash
  promise_impressions  integer NOT NULL DEFAULT 0 CHECK (promise_impressions >= 0),
  estimate             jsonb,
  review_note          text,
  reviewed_by          uuid REFERENCES public.users(id) ON DELETE SET NULL,
  reviewed_at          timestamptz,
  submitted_at         timestamptz,
  settled_at           timestamptz,
  brand                text,                          -- the advertiser's name as approved: a later rename is not shown
  paused_at            timestamptz,                   -- set while the advertiser has it paused
  paused_seconds       integer NOT NULL DEFAULT 0 CHECK (paused_seconds >= 0),  -- time inside its booked weeks spent paused
  created_by           uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  CHECK (status = 'draft' OR status = 'rejected' OR status = 'cancelled' OR (starts_on IS NOT NULL AND ends_on IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS ads_campaigns_advertiser_idx ON ads.campaigns (advertiser_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ads_campaigns_status_idx ON ads.campaigns (status, starts_on, ends_on);

CREATE TABLE IF NOT EXISTS ads.campaign_lines (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id   uuid NOT NULL REFERENCES ads.campaigns(id) ON DELETE CASCADE,
  placement_id  text NOT NULL REFERENCES ads.placements(id),
  slots         smallint NOT NULL DEFAULT 1 CHECK (slots BETWEEN 1 AND 64),
  UNIQUE (campaign_id, placement_id)
);

CREATE TABLE IF NOT EXISTS ads.bookings (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id   uuid NOT NULL REFERENCES ads.campaigns(id) ON DELETE CASCADE,
  line_id       uuid NOT NULL REFERENCES ads.campaign_lines(id) ON DELETE CASCADE,
  placement_id  text NOT NULL REFERENCES ads.placements(id),
  market        text NOT NULL REFERENCES ads.markets(code),
  week_start    date NOT NULL CHECK (extract(isodow FROM week_start) = 1),
  units         smallint NOT NULL CHECK (units >= 1),
  price_cents   integer NOT NULL CHECK (price_cents >= 0),
  UNIQUE (line_id, market, week_start)
);
CREATE INDEX IF NOT EXISTS ads_bookings_slot_idx ON ads.bookings (placement_id, market, week_start);
CREATE INDEX IF NOT EXISTS ads_bookings_campaign_idx ON ads.bookings (campaign_id);
-- Availability reads every booking of a set of weeks.
CREATE INDEX IF NOT EXISTS ads_bookings_week_idx ON ads.bookings (week_start, placement_id, market);

-- ── money ──────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ads.topups (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  advertiser_id      uuid NOT NULL REFERENCES ads.advertisers(id) ON DELETE RESTRICT,  -- money records never cascade away
  amount_cents       integer NOT NULL CHECK (amount_cents > 0),
  method             text NOT NULL CHECK (method IN ('card', 'bank')),
  status             text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'cancelled')),
  reference          text NOT NULL UNIQUE,        -- shown on bank transfers, e.g. QBA-7F3K2M
  stripe_session_id  text UNIQUE,
  stripe_payment_intent_id text UNIQUE,           -- how a later refund or dispute finds its top-up
  created_by         uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  paid_at            timestamptz
);
CREATE INDEX IF NOT EXISTS ads_topups_advertiser_idx ON ads.topups (advertiser_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ads_topups_status_idx ON ads.topups (status, created_at);

CREATE TABLE IF NOT EXISTS ads.ledger (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  advertiser_id  uuid NOT NULL REFERENCES ads.advertisers(id) ON DELETE RESTRICT,  -- money records never cascade away
  kind           text NOT NULL CHECK (kind IN ('topup', 'pilot_credit', 'match_credit', 'goodwill_credit',
                                               'shortfall_credit', 'hold', 'release', 'refund', 'credit_expiry')),
  cash_cents     integer NOT NULL DEFAULT 0,      -- signed
  credit_cents   integer NOT NULL DEFAULT 0,      -- signed
  campaign_id    uuid REFERENCES ads.campaigns(id) ON DELETE SET NULL,
  topup_id       uuid REFERENCES ads.topups(id) ON DELETE RESTRICT,
  ref            text,                            -- a caller's idempotency key (goodwill credit)
  note           text NOT NULL DEFAULT '',
  created_by     uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ads_ledger_advertiser_idx ON ads.ledger (advertiser_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ads_ledger_campaign_idx ON ads.ledger (campaign_id) WHERE campaign_id IS NOT NULL;
-- A retried webhook, a second "mark paid" or a second settlement run can never pay twice.
CREATE UNIQUE INDEX IF NOT EXISTS ads_ledger_one_topup_uidx ON ads.ledger (topup_id) WHERE kind = 'topup';
CREATE UNIQUE INDEX IF NOT EXISTS ads_ledger_one_match_uidx ON ads.ledger (advertiser_id) WHERE kind = 'match_credit';
CREATE UNIQUE INDEX IF NOT EXISTS ads_ledger_one_pilot_uidx ON ads.ledger (advertiser_id) WHERE kind = 'pilot_credit';
CREATE UNIQUE INDEX IF NOT EXISTS ads_ledger_one_shortfall_uidx ON ads.ledger (campaign_id) WHERE kind = 'shortfall_credit';
CREATE UNIQUE INDEX IF NOT EXISTS ads_ledger_ref_uidx ON ads.ledger (advertiser_id, kind, ref) WHERE ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS ads_ledger_topup_idx ON ads.ledger (topup_id) WHERE topup_id IS NOT NULL;

-- ── delivery ───────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ads.delivery (
  campaign_id      uuid NOT NULL REFERENCES ads.campaigns(id) ON DELETE CASCADE,
  line_id          uuid NOT NULL REFERENCES ads.campaign_lines(id) ON DELETE CASCADE,
  placement_id     text NOT NULL,
  market           text NOT NULL,
  day              date NOT NULL,
  game             text NOT NULL,
  device           text NOT NULL CHECK (device IN ('phone', 'computer', 'tablet')),
  impressions      integer NOT NULL DEFAULT 0,
  shows            integer NOT NULL DEFAULT 0,
  seconds_in_view  integer NOT NULL DEFAULT 0,
  clicks           integer NOT NULL DEFAULT 0,
  code_copies      integer NOT NULL DEFAULT 0,
  PRIMARY KEY (line_id, market, day, game, device)
);
CREATE INDEX IF NOT EXISTS ads_delivery_campaign_idx ON ads.delivery (campaign_id, day);

-- One viewable impression per line per game session. The row also carries what that session has reported so far, so
-- one session can never report more shows, seconds or taps than a real one could, and who minted it (a hashed address
-- and the serve token), so one client cannot mint impressions without end.
CREATE TABLE IF NOT EXISTS ads.impression_keys (
  line_id      uuid NOT NULL REFERENCES ads.campaign_lines(id) ON DELETE CASCADE,
  session_key  text NOT NULL,
  day          date NOT NULL,
  ip_hash      text NOT NULL DEFAULT '',
  token_id     text NOT NULL DEFAULT '',
  shows        integer NOT NULL DEFAULT 0,
  seconds      integer NOT NULL DEFAULT 0,
  clicks       integer NOT NULL DEFAULT 0,
  codes        integer NOT NULL DEFAULT 0,
  PRIMARY KEY (line_id, session_key)
);
CREATE INDEX IF NOT EXISTS ads_impression_keys_day_idx ON ads.impression_keys (day);
CREATE INDEX IF NOT EXISTS ads_impression_keys_ip_idx ON ads.impression_keys (line_id, day, ip_hash);
CREATE INDEX IF NOT EXISTS ads_impression_keys_token_idx ON ads.impression_keys (token_id, line_id);

-- Unique people reached by a campaign. The viewer id is stored only as a salted hash.
CREATE TABLE IF NOT EXISTS ads.viewers (
  campaign_id  uuid NOT NULL REFERENCES ads.campaigns(id) ON DELETE CASCADE,
  viewer_hash  text NOT NULL,
  first_day    date NOT NULL,
  PRIMARY KEY (campaign_id, viewer_hash)
);

-- ── leads and proposals ────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ads.leads (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  advertiser_id  uuid REFERENCES ads.advertisers(id) ON DELETE SET NULL,
  company        text NOT NULL,
  email          text NOT NULL,
  wants          text[] NOT NULL DEFAULT '{}',
  budget         text NOT NULL DEFAULT '',
  notes          text NOT NULL DEFAULT '',
  stage          text NOT NULL DEFAULT 'new' CHECK (stage IN ('new', 'proposal', 'won', 'lost')),
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ads_leads_stage_idx ON ads.leads (stage, created_at DESC);

CREATE TABLE IF NOT EXISTS ads.proposals (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lead_id        uuid REFERENCES ads.leads(id) ON DELETE SET NULL,
  advertiser_id  uuid NOT NULL REFERENCES ads.advertisers(id) ON DELETE CASCADE,
  title          text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 160),
  items          text[] NOT NULL DEFAULT '{}',
  price_cents    integer NOT NULL CHECK (price_cents >= 0),
  state          text NOT NULL DEFAULT 'sent' CHECK (state IN ('sent', 'accepted', 'declined')),
  created_by     uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  accepted_at    timestamptz
);
CREATE INDEX IF NOT EXISTS ads_proposals_advertiser_idx ON ads.proposals (advertiser_id, created_at DESC);

-- ── seed: markets, placements, settings ────────────────────────────────────
INSERT INTO ads.markets (code, iso, name, tier, sort) VALUES
  ('tr',  'TR', 'Türkiye',             1, 10),
  ('br',  'BR', 'Brazil',              2, 20),
  ('gb',  'GB', 'United Kingdom',      0, 30),
  ('es',  'ES', 'Spain',               0, 40),
  ('ar',  'AR', 'Argentina',           2, 50),
  ('us',  'US', 'United States',       0, 60),
  ('in',  'IN', 'India',               2, 70),
  ('ge',  'GE', 'Georgia',             1, 80),
  ('de',  'DE', 'Germany',             0, 90),
  ('row', NULL, 'Every other country', 2, 100)
ON CONFLICT (code) DO NOTHING;

-- `daily` is seeded off sale: the game does not show it yet. Staff switch it on in the rate card when it does.
INSERT INTO ads.placements (id, name, kind, mode, capacity, base, coverage, rates, freq, sort, enabled) VALUES
  ('boards', 'Stadium boards',     'board',  'self',   8, 'board',   1,    '{3200,2400,1400}', 2.9, 10, true),
  ('queue',  'Matchmaking screen', 'card',   'self',   1, 'queue',   1,    '{1400,1000,600}',  2.6, 20, true),
  ('result', 'Full-time card',     'card',   'self',   2, 'result',  0.5,  '{1200,900,500}',   3.2, 30, true),
  ('daily',  'Daily game partner', 'card',   'self',   3, 'daily',   0.34, '{2200,1600,900}',  3.4, 40, false),
  ('home',   'Home billboard',     'card',   'self',   4, 'home',    0.25, '{1000,700,400}',   4.5, 50, true),
  ('tifo',   'Kick-off tifo',      'custom', 'assist', 1, 'kickoff', 1,    '{4400,3200,1800}', 2.4, 60, true)
ON CONFLICT (id) DO NOTHING;

INSERT INTO ads.settings (key, value) VALUES
  ('loop',              '{"slots": 8, "seconds": 6, "secondsPerMatchPerSlot": 40}'),
  ('shares',            '[{"slots":1,"mult":1},{"slots":2,"mult":1.9},{"slots":4,"mult":3.4},{"slots":8,"mult":5.5}]'),
  ('pricing',           '{"minCents": 4000, "roundCents": 500, "multiMarketMin": 5, "multiMarketDiscount": 0.15}'),
  ('credits',           '{"pilotDefaultCents": 10000, "matchCapCents": 25000, "validDays": 30}'),
  ('estimate',          '{"low": 0.8, "high": 1.15, "inViewRate": 0.93}'),
  ('blockedIndustries', '["betting","alcohol","crypto"]'),
  ('inventory',         'null')
ON CONFLICT (key) DO NOTHING;

-- ── server-only ────────────────────────────────────────────────────────────
ALTER TABLE ads.markets         ENABLE ROW LEVEL SECURITY;
ALTER TABLE ads.placements      ENABLE ROW LEVEL SECURITY;
ALTER TABLE ads.settings        ENABLE ROW LEVEL SECURITY;
ALTER TABLE ads.invites         ENABLE ROW LEVEL SECURITY;
ALTER TABLE ads.advertisers     ENABLE ROW LEVEL SECURITY;
ALTER TABLE ads.members         ENABLE ROW LEVEL SECURITY;
ALTER TABLE ads.member_invites  ENABLE ROW LEVEL SECURITY;
ALTER TABLE ads.creatives       ENABLE ROW LEVEL SECURITY;
ALTER TABLE ads.campaigns       ENABLE ROW LEVEL SECURITY;
ALTER TABLE ads.campaign_lines  ENABLE ROW LEVEL SECURITY;
ALTER TABLE ads.bookings        ENABLE ROW LEVEL SECURITY;
ALTER TABLE ads.topups          ENABLE ROW LEVEL SECURITY;
ALTER TABLE ads.ledger          ENABLE ROW LEVEL SECURITY;
ALTER TABLE ads.delivery        ENABLE ROW LEVEL SECURITY;
ALTER TABLE ads.impression_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE ads.viewers         ENABLE ROW LEVEL SECURITY;
ALTER TABLE ads.leads           ENABLE ROW LEVEL SECURITY;
ALTER TABLE ads.proposals       ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON SCHEMA ads FROM PUBLIC, anon, authenticated;
REVOKE ALL ON ALL TABLES IN SCHEMA ads FROM PUBLIC, anon, authenticated;
