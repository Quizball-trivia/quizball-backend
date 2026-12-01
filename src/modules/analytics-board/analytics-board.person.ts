import { z } from 'zod';
import { coinPartsToDisplay } from '../store/coin-amount.js';
import type { Tx } from './analytics-board.db.js';

// One person, PostHog's person page: who they are, what they did, and every property we know.
// Runs on the production database next to live play and Supabase Auth, so every query is an indexed lookup for this
// person's own identities (account id, linked guest journeys, browsers that signed in as the account).

const uuid = z.string().uuid().transform((s) => s.toLowerCase());

export const personParamsSchema = z.object({ kind: z.enum(['registered', 'guest']), id: uuid });
export type PersonParams = z.infer<typeof personParamsSchema>;

const CURSOR = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(\.\d{1,6})?([+-](0\d|1[0-5])(:?[0-5]\d)?|Z)?\|([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\|(web|server)$/;

/** A cursor the database can read: a real calendar timestamp, an event id and its source. */
export function validCursor(c: string): boolean {
  const m = CURSOR.exec(c);
  if (!m) return false;
  const [y, mo, d, h, mi, se] = m.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  const day = new Date(Date.UTC(y, mo - 1, d));
  return day.getUTCFullYear() === y && day.getUTCMonth() === mo - 1 && day.getUTCDate() === d && h < 24 && mi < 60 && se < 60;
}

/** `before` is the opaque cursor the previous page returned (`<timestamp>|<event id>|<source>`). */
export const personEventsQuerySchema = z.object({
  before: z.string().max(120).refine(validCursor, 'Invalid cursor').optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});
export type PersonEventsQuery = z.infer<typeof personEventsQuerySchema>;

type Value = string | number | boolean | null;

export interface PersonDetail {
  kind: 'registered' | 'guest';
  id: string;
  name: string | null;
  email: string | null;
  country: string | null;
  avatarUrl: string | null;
  createdAt: string | null;
  /** Ids the tracked events of this person carry (account id, browsers linked at sign-in). */
  distinctIds: string[];
  /** Guest journeys that became this member (their pre-signup play counts here). */
  linkedGuests: string[];
  /** True when the person has more linked journeys or browsers than one page reads, so totals are a lower bound. */
  identityTruncated: boolean;
  /**
   * Guest only: the member this guest became. Their play is counted under the member since the link, so the guest's
   * own counters are not their history any more; the CMS opens the member instead.
   */
  mergedInto: string | null;
  /** False when our own event tracking can't be attributed here: web numbers are then unknown, not zero. */
  tracked: boolean;
  stats: {
    /** Georgia day the account (or guest journey) was created — the same "first seen" as the Persons list. */
    firstSeen: string | null;
    firstPlayed: string | null;
    lastSeen: string | null;
    activeDays: number;
    activeDays30: number;
    gamesPlayed: number;
    matches: number;
    wins: number;
    coins: number | null;
    xp: number | null;
    rankedTier: string | null;
    rankedRp: number | null;
    /** Completed store purchases (any currency); money per currency (minor units) and coins spent separately. */
    purchases: number;
    money: { currency: string; cents: number }[];
    coinsSpent: number;
    pageviews: number | null;
    sessions: number | null;
    lastTracked: string | null;
  };
  /** Games played per game (Georgia days, from the daily player rollup), most played first. */
  games: { mode: string; plays: number; days: number; lastDay: string }[];
  /** Matches per match mode with wins (the match's winner). */
  matchModes: { mode: string; matches: number; wins: number }[];
  /** Flat PostHog-style properties: profile, first touch, latest device, guest origin. */
  properties: Record<string, Value>;
}

export interface PersonEvent {
  id: string;
  at: string;
  event: string;
  source: 'web' | 'server';
  path: string | null;
  host: string | null;
  country: string | null;
  browser: string | null;
  os: string | null;
  deviceType: string | null;
  props: Record<string, Value>;
}

const MATCH_MODE = `CASE WHEN m.game_variant = 'football_grid' THEN 'grid'
  WHEN m.game_variant = 'friendly_party_quiz' THEN 'party_quiz'
  WHEN m.mode = 'auction' THEN 'auction' WHEN m.mode = 'ranked' THEN 'ranked' ELSE 'friendly' END`;
const MAX_JOURNEYS = 200;
const MAX_ALIASES = 50;
const UUID_RE = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

const iso = (v: Date | string | null | undefined) => (v == null ? null : new Date(v).toISOString());

async function hasEvents(tx: Tx): Promise<boolean> {
  const [r] = await tx<{ ok: boolean }[]>`SELECT to_regclass('analytics.events') IS NOT NULL AS ok`;
  return Boolean(r?.ok);
}

/** Who this person is across our tables. */
interface Identity {
  kind: 'registered' | 'guest';
  /** Account ids whose matches and events are this person's: the member (first) plus guest accounts of their journeys. */
  userIds: string[];
  /** audience.player_days idents ('u:<id>' / 'g:<guest id>'). */
  idents: string[];
  /** Linked guest journey ids (registered only). */
  guestIds: string[];
  /** Browsers that signed in only as this member ($identify): their web events count, never server events. */
  aliases: string[];
  truncated: boolean;
}

async function resolve(tx: Tx, p: PersonParams, tracked: boolean): Promise<Identity | null> {
  if (p.kind === 'registered') {
    // The same people the Persons list shows as members.
    const [u] = await tx<{ id: string }[]>`
      SELECT id::text FROM users
       WHERE id = ${p.id}::uuid AND NOT is_guest AND NOT is_ai AND NOT is_seed AND NOT is_deleted AND deleted_at IS NULL
         AND partner_slug IS NULL`;
    if (!u) return null;
    const journeys = await tx<{ guest_id: string; guest_user_id: string | null }[]>`
      SELECT guest_id::text, guest_user_id::text FROM guest_journeys WHERE linked_user_id = ${p.id}::uuid
       ORDER BY created_at DESC, guest_id LIMIT ${MAX_JOURNEYS + 1}`;
    const kept = journeys.slice(0, MAX_JOURNEYS);
    const browsers = tracked ? await linkedBrowsers(tx, p.id) : { aliases: [], more: false };
    const userIds = [p.id, ...(await guestAccounts(tx, kept)).filter((x) => x !== p.id)];
    return {
      kind: 'registered',
      userIds,
      idents: [`u:${p.id}`, ...kept.map((j) => `g:${j.guest_id}`)],
      guestIds: kept.map((j) => j.guest_id),
      // A retired guest account (users row gone, still in audience.guest_accounts) is already an account scan.
      aliases: browsers.aliases.filter((a) => !userIds.includes(a.toLowerCase())),
      truncated: journeys.length > MAX_JOURNEYS || browsers.more,
    };
  }
  const [g] = await tx<{ guest_id: string; guest_user_id: string | null }[]>`
    SELECT guest_id::text, guest_user_id::text FROM guest_journeys WHERE guest_id = ${p.id}::uuid`;
  if (!g) return null;
  return { kind: 'guest', userIds: await guestAccounts(tx, [g]), idents: [`g:${g.guest_id}`], guestIds: [], aliases: [], truncated: false };
}

/**
 * The users rows guests play under: the journey's guest_user_id, the guest identity (friend lobbies provision one
 * before the journey is linked to a member), and audience.guest_accounts, which keeps that link after guest cleanup
 * deletes the identity (45 idle days).
 */
async function guestAccounts(tx: Tx, journeys: { guest_id: string; guest_user_id: string | null }[]): Promise<string[]> {
  if (journeys.length === 0) return [];
  const gids = journeys.map((j) => j.guest_id);
  const rows = await tx<{ user_id: string }[]>`
    SELECT user_id::text FROM user_identities WHERE provider = 'guest' AND subject = ANY(${gids}::text[])
    UNION
    SELECT user_id::text FROM audience.guest_accounts WHERE guest_id = ANY(${gids}::text[])`;
  const ids = new Set(journeys.map((j) => j.guest_user_id).filter((x): x is string => !!x));
  for (const r of rows) ids.add(r.user_id);
  return [...ids];
}

/**
 * Browser ids that signed in as this account and as nobody else, newest first. A browser another account also signed
 * in from, or an id that is itself an account, is ambiguous and stays out of this person's history.
 */
async function linkedBrowsers(tx: Tx, userId: string): Promise<{ aliases: string[]; more: boolean }> {
  const rows = await tx<{ anon: string }[]>`
    WITH mine AS (
      SELECT props->>'$anon_distinct_id' AS anon, max(ts) AS last FROM analytics.events
       WHERE user_id = ${userId}::uuid AND event = '$identify' AND props->>'$anon_distinct_id' IS NOT NULL
       GROUP BY 1)
    SELECT m.anon FROM mine m
     WHERE m.anon <> ${userId}
       AND NOT EXISTS (SELECT 1 FROM analytics.events o
                        WHERE o.event = '$identify' AND o.props->>'$anon_distinct_id' = m.anon
                          AND o.user_id IS DISTINCT FROM ${userId}::uuid)
       AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = CASE WHEN m.anon ~* ${UUID_RE} THEN m.anon::uuid END)
     ORDER BY m.last DESC, m.anon LIMIT ${MAX_ALIASES + 1}`;
  return { aliases: rows.slice(0, MAX_ALIASES).map((r) => r.anon), more: rows.length > MAX_ALIASES };
}

/**
 * One indexed scan per account id and one per linked browser (web events only); callers UNION ALL them. The
 * browser scans never overlap the account scans: a browser id is never an account id (linkedBrowsers).
 */
function identityScans(tx: Tx, who: Identity, select: (where: ReturnType<Tx>) => ReturnType<Tx>): ReturnType<Tx>[] {
  // A guest's browser can't be tied to them, so a guest's log is the server events of their guest accounts only.
  const own = who.kind === 'guest' ? tx`AND e.source = 'server'` : tx``;
  return [
    ...who.userIds.map((uid) => select(tx`e.user_id = ${uid}::uuid ${own}`)),
    ...who.aliases.map((a) => select(tx`e.distinct_id = ${a} AND e.source = 'web'`)),
  ];
}

function unionAll(tx: Tx, parts: ReturnType<Tx>[]): ReturnType<Tx> {
  return parts.reduce((acc, part, i) => (i === 0 ? part : tx`${acc} UNION ALL ${part}`));
}

interface EventRow {
  id: string; ts: Date; ts_text: string; event: string; source: 'web' | 'server'; path: string | null; host: string | null;
  country: string | null; browser: string | null; os: string | null; device_type: string | null; props: Record<string, Value>;
}

async function eventPage(tx: Tx, who: Identity, before: string | undefined, limit: number): Promise<EventRow[]> {
  const [cts, cid, csrc] = before ? before.split('|') : [];
  // Seek on the full key (ts, id, source): a web and a server row may share an id and a timestamp.
  const seek = cts && cid && csrc ? tx`AND (e.ts, e.id, e.source) < (${cts}::timestamptz, ${cid}::uuid, ${csrc}::text)` : tx``;
  const parts = identityScans(tx, who, (where) => tx`
    (SELECT e.id::text, e.ts, e.ts::text AS ts_text, e.event, e.source, e.path, e.host, e.country, e.browser, e.os,
            e.device_type, e.props
       FROM analytics.events e WHERE ${where} ${seek}
      ORDER BY e.ts DESC, e.id DESC, e.source DESC LIMIT ${limit + 1})`);
  if (parts.length === 0) return [];
  return tx<EventRow[]>`
    SELECT DISTINCT ON (ts, id, source) * FROM (${unionAll(tx, parts)}) x
     ORDER BY ts DESC, id DESC, source DESC LIMIT ${limit + 1}`;
}

export const personRepo = {
  async detail(tx: Tx, p: PersonParams): Promise<PersonDetail | null> {
    const tracked = await hasEvents(tx);
    const who = await resolve(tx, p, tracked);
    if (!who) return null;
    return who.kind === 'registered' ? registered(tx, p.id, who, tracked) : guest(tx, p.id, who);
  },

  /** null = no such person (404). */
  async events(tx: Tx, p: PersonParams, q: PersonEventsQuery): Promise<{ events: PersonEvent[]; nextBefore: string | null; tracked: boolean } | null> {
    const tracked = await hasEvents(tx);
    const who = await resolve(tx, p, tracked);
    if (!who) return null;
    // Guests: the server events of their guest accounts (their browsers can't be attributed).
    if (!tracked) return { events: [], nextBefore: null, tracked };
    const rows = await eventPage(tx, who, q.before, q.limit);
    const page = rows.slice(0, q.limit);
    const last = page[page.length - 1];
    return {
      events: page.map((r) => ({
        id: r.id, at: iso(r.ts)!, event: r.event, source: r.source, path: r.path, host: r.host, country: r.country,
        browser: r.browser, os: r.os, deviceType: r.device_type, props: r.props ?? {},
      })),
      nextBefore: rows.length > q.limit && last ? `${last.ts_text}|${last.id}|${last.source}` : null,
      tracked,
    };
  },
};

async function playStats(tx: Tx, who: Identity) {
  const [days] = await tx<{ first: string | null; last: string | null; n: number; n30: number; plays: number }[]>`
    SELECT min(day)::text AS first, max(day)::text AS last, count(DISTINCT day)::int AS n,
           count(DISTINCT day) FILTER (WHERE day > (now() AT TIME ZONE 'Asia/Tbilisi')::date - 30)::int AS n30,
           coalesce(sum(plays), 0)::int AS plays
      FROM audience.player_days WHERE ident = ANY(${who.idents}::text[])`;
  const games = await tx<{ mode: string; plays: number; days: number; last_day: string }[]>`
    SELECT mode, sum(plays)::int AS plays, count(DISTINCT day)::int AS days, max(day)::text AS last_day
      FROM audience.player_days WHERE ident = ANY(${who.idents}::text[])
     GROUP BY mode ORDER BY plays DESC, mode`;
  const matchModes = who.userIds.length === 0 ? [] : await tx<{ mode: string; matches: number; wins: number }[]>`
    SELECT ${tx.unsafe(MATCH_MODE)} AS mode, count(DISTINCT m.id)::int AS matches,
           -- A shared first place in Auction stores no winner; every seat placed 1st won (as the matches dashboard).
           count(DISTINCT m.id) FILTER (WHERE m.winner_user_id = mp.user_id OR (m.mode = 'auction' AND mp.placement = 1))::int AS wins
      FROM match_players mp JOIN matches m ON m.id = mp.match_id
     WHERE mp.user_id = ANY(${who.userIds}::uuid[]) AND NOT m.is_dev AND m.status = 'completed'
     GROUP BY 1 ORDER BY matches DESC, mode`;
  return {
    days: days ?? { first: null, last: null, n: 0, n30: 0, plays: 0 },
    games: games.map((g) => ({ mode: g.mode, plays: g.plays, days: g.days, lastDay: g.last_day })),
    matchModes,
  };
}

/** Sign-in providers on the Supabase account behind this member; null when auth isn't readable here. */
async function signInMethods(tx: Tx, userId: string): Promise<string | null> {
  try {
    // A savepoint: a permission error on auth.users must not abort the rest of the profile.
    return await (tx as unknown as { savepoint: <T>(fn: (s: Tx) => Promise<T>) => Promise<T> }).savepoint(async (s) => {
      const rows = await s<{ provider: string | null }[]>`
        SELECT DISTINCT coalesce(p.value, a.raw_app_meta_data->>'provider') AS provider
          FROM user_identities i
          JOIN auth.users a ON a.id = CASE WHEN i.subject ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                                           THEN i.subject::uuid END
          LEFT JOIN LATERAL jsonb_array_elements_text(a.raw_app_meta_data->'providers') p(value) ON true
         WHERE i.provider = 'supabase' AND i.user_id = ${userId}::uuid`;
      return rows.map((r) => r.provider).filter((x): x is string => !!x).sort().join(', ') || null;
    });
  } catch {
    return null;
  }
}

type Edge = {
  referring_domain: string | null; path: string | null; props: Record<string, Value>; country: string | null;
  browser: string | null; os: string | null; device_type: string | null; host: string | null;
};

async function webProfile(tx: Tx, who: Identity) {
  // Lifetime web counts read only this person's index ranges (account ids, linked browsers); web rows only.
  const counts = identityScans(tx, who, (where) => tx`
    SELECT e.id, e.event, e.session_id, e.ts FROM analytics.events e WHERE ${where} AND e.source = 'web'`);
  const [w] = await tx<{ pageviews: number; sessions: number; last: Date | null }[]>`
    SELECT count(DISTINCT id) FILTER (WHERE event = '$pageview')::int AS pageviews, count(DISTINCT session_id)::int AS sessions,
           max(ts) AS last
      FROM (${unionAll(tx, counts)}) x`;
  const edge = async (dir: 'ASC' | 'DESC') => {
    const parts = identityScans(tx, who, (where) => tx`
      (SELECT e.ts, e.referring_domain, e.path, e.props, e.country, e.browser, e.os, e.device_type, e.host
         FROM analytics.events e WHERE ${where} AND e.source = 'web' ORDER BY e.ts ${tx.unsafe(dir)} LIMIT 1)`);
    const [row] = await tx<Edge[]>`SELECT * FROM (${unionAll(tx, parts)}) x ORDER BY ts ${tx.unsafe(dir)} LIMIT 1`;
    return row;
  };
  return { pageviews: w?.pageviews ?? 0, sessions: w?.sessions ?? 0, last: iso(w?.last), first: await edge('ASC'), latest: await edge('DESC') };
}

async function registered(tx: Tx, id: string, who: Identity, tracked: boolean): Promise<PersonDetail> {
  const [u] = await tx<{
    id: string; nickname: string | null; email: string | null; country: string | null; avatar_url: string | null;
    created_at: Date; created_day: string; role: string | null; preferred_language: string | null; favorite_club: string | null;
    coins: number | null; coin_fraction_minor: number | null; total_xp: number | null; is_banned: boolean | null;
    partner_slug: string | null; phone_verified: boolean;
  }[]>`
    SELECT id::text, nickname, email, country, avatar_url, created_at,
           to_char((created_at AT TIME ZONE 'Asia/Tbilisi')::date, 'YYYY-MM-DD') AS created_day, role, preferred_language,
           favorite_club, coins, coin_fraction_minor, total_xp::int AS total_xp, is_banned, partner_slug,
           phone_verified_at IS NOT NULL AS phone_verified
      FROM users WHERE id = ${id}::uuid`;
  const { days, games, matchModes } = await playStats(tx, who);
  const [ranked] = await tx<{ tier: string | null; rp: number | null }[]>`
    SELECT tier::text, rp FROM ranked_profiles WHERE user_id = ${id}::uuid`;
  // Coin purchases are stored with currency 'coins' (amount = coins); every other currency is money, kept apart.
  const buys = await tx<{ currency: string; n: number; amount: number }[]>`
    SELECT lower(currency) AS currency, count(*)::int AS n, coalesce(sum(amount_cents), 0)::int AS amount
      FROM store_purchases WHERE user_id = ${id}::uuid AND status = 'completed'
     GROUP BY 1 ORDER BY 1`;
  const coinBuys = buys.find((b) => b.currency === 'coins');
  const coins = u!.coins == null ? null
    : u!.coin_fraction_minor == null ? u!.coins : coinPartsToDisplay(u!.coins, u!.coin_fraction_minor);
  const [origin] = await tx<{ first_play_at: Date | null; first_mode: string | null; link_type: string | null }[]>`
    SELECT first_play_at, first_mode, link_type FROM guest_journeys
     WHERE linked_user_id = ${id}::uuid AND first_play_at IS NOT NULL
     ORDER BY first_play_at LIMIT 1`;
  const signIn = await signInMethods(tx, id);

  const props: Record<string, Value> = {};
  let web: Awaited<ReturnType<typeof webProfile>> | null = null;
  if (tracked) {
    web = await webProfile(tx, who);
    // First touch from the earliest web event, latest device from the newest one (PostHog's $initial_* and $browser).
    if (web.first) {
      props.$initial_referring_domain = web.first.referring_domain;
      props.$initial_pathname = web.first.path;
      for (const k of ['utm_source', 'utm_medium', 'utm_campaign']) {
        const v = web.first.props?.[`$initial_${k}`] ?? web.first.props?.[k];
        if (v != null) props[`$initial_${k}`] = v;
      }
      props.$initial_geoip_country_code = web.first.country;
    }
    if (web.latest) {
      props.$browser = web.latest.browser;
      props.$os = web.latest.os;
      props.$device_type = web.latest.device_type;
      props.$geoip_country_code = web.latest.country;
      props.$host = web.latest.host;
    }
  }

  Object.assign(props, {
    email: u!.email,
    name: u!.nickname,
    country: u!.country,
    created_at: iso(u!.created_at),
    sign_in_methods: signIn,
    preferred_language: u!.preferred_language,
    favorite_club: u!.favorite_club,
    role: u!.role,
    coins,
    xp: u!.total_xp,
    ranked_tier: ranked?.tier ?? null,
    ranked_rp: ranked?.rp ?? null,
    phone_verified: u!.phone_verified,
    is_banned: u!.is_banned ?? false,
    partner: u!.partner_slug,
    // Played as a guest before the account existed (a later guest session that signed back in doesn't count).
    played_as_guest_first: Boolean(origin?.first_play_at && origin.first_play_at < u!.created_at),
    linked_guest_journeys: who.guestIds.length,
    guest_first_play_at: iso(origin?.first_play_at),
    guest_first_game: origin?.first_mode ?? null,
    guest_link: origin?.link_type ?? null,
  });

  return {
    kind: 'registered',
    id: u!.id,
    name: u!.nickname,
    email: u!.email,
    country: u!.country,
    avatarUrl: u!.avatar_url,
    createdAt: iso(u!.created_at),
    distinctIds: [...who.userIds, ...who.aliases],
    linkedGuests: who.guestIds,
    identityTruncated: who.truncated,
    mergedInto: null,
    tracked,
    stats: {
      firstSeen: u!.created_day,
      firstPlayed: days.first,
      lastSeen: days.last,
      activeDays: days.n,
      activeDays30: days.n30,
      gamesPlayed: days.plays,
      matches: matchModes.reduce((s, r) => s + r.matches, 0),
      wins: matchModes.reduce((s, r) => s + r.wins, 0),
      coins,
      xp: u!.total_xp,
      rankedTier: ranked?.tier ?? null,
      rankedRp: ranked?.rp ?? null,
      purchases: buys.reduce((n, b) => n + b.n, 0),
      money: buys.filter((b) => b.currency !== 'coins').map((b) => ({ currency: b.currency, cents: b.amount })),
      coinsSpent: coinBuys?.amount ?? 0,
      pageviews: web ? web.pageviews : null,
      sessions: web ? web.sessions : null,
      lastTracked: web ? web.last : null,
    },
    games,
    matchModes,
    properties: props,
  };
}

async function guest(tx: Tx, guestId: string, who: Identity): Promise<PersonDetail> {
  const [g] = await tx<{
    guest_id: string; created_at: Date; created_day: string; country: string | null; locale: string | null;
    first_play_at: Date | null; first_mode: string | null; linked_user_id: string | null; linked_at: Date | null;
    link_type: string | null; first_play_platform: string | null;
  }[]>`
    SELECT guest_id::text, created_at, to_char((created_at AT TIME ZONE 'Asia/Tbilisi')::date, 'YYYY-MM-DD') AS created_day,
           country, locale, first_play_at, first_mode, linked_user_id::text, linked_at, link_type, first_play_platform
      FROM guest_journeys WHERE guest_id = ${guestId}::uuid`;
  const [member] = g!.linked_user_id ? await tx<{ id: string }[]>`
    SELECT id::text FROM users
     WHERE id = ${g!.linked_user_id}::uuid AND NOT is_guest AND NOT is_ai AND NOT is_seed AND NOT is_deleted
       AND deleted_at IS NULL AND partner_slug IS NULL` : [];
  const { days, games, matchModes } = await playStats(tx, who);
  return {
    kind: 'guest',
    id: g!.guest_id,
    mergedInto: member?.id ?? null,
    name: null,
    email: null,
    country: g!.country,
    avatarUrl: null,
    createdAt: iso(g!.created_at),
    distinctIds: [g!.guest_id, ...who.userIds],
    linkedGuests: [],
    identityTruncated: false,
    // Guest browsers are not linked to the guest id in our events, so web numbers are unknown for guests (their
    // server events still show in the event log).
    tracked: false,
    stats: {
      firstSeen: g!.created_day,
      firstPlayed: days.first,
      lastSeen: days.last,
      activeDays: days.n,
      activeDays30: days.n30,
      gamesPlayed: days.plays,
      matches: matchModes.reduce((s, r) => s + r.matches, 0),
      wins: matchModes.reduce((s, r) => s + r.wins, 0),
      coins: null, xp: null, rankedTier: null, rankedRp: null, purchases: 0, money: [], coinsSpent: 0,
      pageviews: null, sessions: null, lastTracked: null,
    },
    games,
    matchModes,
    properties: {
      guest_id: g!.guest_id,
      country: g!.country,
      locale: g!.locale,
      created_at: iso(g!.created_at),
      first_play_at: iso(g!.first_play_at),
      first_game: g!.first_mode,
      first_play_platform: g!.first_play_platform,
      became_member: g!.linked_user_id,
      linked_at: iso(g!.linked_at),
      link_type: g!.link_type,
    },
  };
}
