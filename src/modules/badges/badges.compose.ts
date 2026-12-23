import { config } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { achievementsService } from '../achievements/achievements.service.js';
import { rewardsState } from '../rewards/rewards.read.js';
import {
  BADGE_DEFS, BADGE_BY_KEY, CABINET_TIERS, CLASSIC_IDS, SPECIALIST_BRONZE, SPECIALIST_SILVER, badgesProjecting, badgesVisible, eventKindOf,
  type BadgeFamily, type EventKind,
} from './badges.definitions.js';
import { distinctBadgeCount, gameDays, refreshDerived, streakFacts } from './badges.derived.js';
import { nameCategories, scopeParams, summarize, titleMatches, type BadgeSummary } from './badges.flair.js';
import { familyOffered } from './badges.offered.js';
import { badgesRepo, db, type BadgeGrantRow } from './badges.repo.js';
import { TITLE_DEFS, type TitleSeal } from './badges.titles.js';

type Q = Parameters<typeof db>[0];

/** Everything a member holds, owner-bound: grants, event awards, legacy Classics (stored, snapshotted or shown). */
export interface EarnedRecords {
  grants: BadgeGrantRow[];
  events: Array<{ id: string; event_slug: string; place: number; awarded_at: Date }>;
  legacy: Map<string, { unlockedAt: Date | null }>;
}

/**
 * Lazily freezes the Classics `listForUser` shows as unlocked into the snapshot (never inventing a date), until the
 * configured reset time: after the Season 3 ranked reset the computed inputs change, so nothing new is frozen then.
 */
type Shown = Awaited<ReturnType<typeof achievementsService.listForUser>>;

async function captureLegacy(userId: string, stored: Map<string, { unlockedAt: Date | null }>, known?: Shown): Promise<void> {
  const until = config.SEASON3_LEGACY_SNAPSHOT_UNTIL ? Date.parse(config.SEASON3_LEGACY_SNAPSHOT_UNTIL) : null;
  if (until !== null && Number.isFinite(until) && Date.now() >= until) return;
  try {
    const shown = known ?? (await achievementsService.listForUser(userId));
    const missing = shown.filter((a) => a.unlocked && !stored.has(a.id) && (CLASSIC_IDS as readonly string[]).includes(a.id));
    if (missing.length === 0) return;
    await sql`
      INSERT INTO legacy_badge_snapshot (user_id, achievement_id, original_unlocked_at, source)
      SELECT ${userId}, r.id, r.at, r.source
      FROM unnest(${missing.map((m) => m.id)}::text[], ${missing.map((m) => m.unlockedAt)}::timestamptz[], ${missing.map((m) => (m.unlockedAt ? 'stored' : 'computed'))}::text[]) AS r(id, at, source)
      ON CONFLICT DO NOTHING`;
    for (const m of missing) stored.set(m.id, { unlockedAt: m.unlockedAt ? new Date(m.unlockedAt) : null });
  } catch (error) {
    logger.warn({ err: error, userId }, 'Legacy badges not captured');
  }
}

export async function earnedRecords(userId: string, opts: { capture?: boolean; shown?: Shown; q?: Q } = {}): Promise<EarnedRecords> {
  const q = opts.q;
  const [grants, events, legacyRows] = await Promise.all([
    badgesRepo.grantsFor(userId, q),
    db(q)<EarnedRecords['events']>`SELECT id, event_slug, place, awarded_at FROM event_awards WHERE user_id = ${userId} ORDER BY awarded_at DESC`,
    db(q)<Array<{ achievement_id: string; at: Date | null }>>`
      SELECT achievement_id, MIN(at) AS at FROM (
        SELECT achievement_id, unlocked_at AS at FROM user_achievements WHERE user_id = ${userId} AND unlocked_at IS NOT NULL
        UNION ALL SELECT achievement_id, original_unlocked_at FROM legacy_badge_snapshot WHERE user_id = ${userId}
      ) l GROUP BY achievement_id`,
  ]);
  const legacy = new Map(legacyRows.filter((r) => (CLASSIC_IDS as readonly string[]).includes(r.achievement_id)).map((r) => [r.achievement_id, { unlockedAt: r.at }]));
  if (opts.capture) await captureLegacy(userId, legacy, opts.shown);
  return { grants: grants.filter((g) => !g.valid_until || g.valid_until > new Date()), events: events.filter((e) => eventKindOf(e.event_slug)), legacy };
}

export interface OwnedTitle { id: string; ref: string; seal: TitleSeal; params: Record<string, string>; validUntil: string | null }

/** The titles these records earn, one per source record (a category Specialist per category, a board per season). */
export function ownedTitles(records: EarnedRecords): OwnedTitle[] {
  const out: OwnedTitle[] = [];
  for (const def of TITLE_DEFS) {
    const s = def.source;
    if (s.kind === 'grant') {
      for (const g of records.grants) {
        if (g.badge_key !== s.badge || g.grade < s.minGrade || (s.maxGrade !== undefined && g.grade > s.maxGrade)) continue;
        out.push({ id: def.id, ref: `grant:${g.id}`, seal: def.seal, params: scopeParams(g.scope_key), validUntil: g.valid_until?.toISOString() ?? null });
      }
    } else if (s.kind === 'legacy') {
      if (records.legacy.has(s.achievement)) out.push({ id: def.id, ref: `legacy:${s.achievement}`, seal: def.seal, params: {}, validUntil: null });
    } else if (s.kind === 'event') {
      const seen = new Set<string>();
      for (const e of records.events) {
        const kind = eventKindOf(e.event_slug);
        if (!kind || kind.kind !== s.event || !s.places.includes(e.place)) continue;
        // One per distinct text: every Weekend League win gives the same title; boards differ by board and season.
        const params = kind.kind === 'season_board' ? kind.params : {};
        const key = JSON.stringify(params);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ id: def.id, ref: `event:${e.id}`, seal: def.seal, params, validUntil: null });
      }
    }
  }
  return out;
}

/** Is this ref one of the member's own earned badges (pinnable)? */
export function earnedRefs(records: EarnedRecords): Set<string> {
  return new Set([
    ...records.grants.filter((g) => showsAsBadge(g.badge_key)).map((g) => `grant:${g.id}`),
    ...records.events.map((e) => `event:${e.id}`),
    ...[...records.legacy.keys()].map((id) => `legacy:${id}`),
  ]);
}

export const DEFAULT_PIN = 'legacy:debut_match';

/** The Professor is a title rung over Specialist grants (IDENTITY §4 #8), not a badge of its own. */
const showsAsBadge = (badgeKey: string) => badgeKey !== 'professor' && !BADGE_BY_KEY.get(badgeKey)?.titleOnly;

/** The pins as shown: the player's choice, or Debut while they never chose. */
export function effectivePins(stored: string[] | null, records: EarnedRecords): string[] {
  if (stored) return stored;
  return records.legacy.has('debut_match') ? [DEFAULT_PIN] : [];
}

export interface CabinetBadge {
  ref: string | null;
  badge: string;
  family: BadgeFamily;
  grade: number;
  maxGrade: number;
  params: Record<string, string>;
  earnedAt: string | null;
  /** Repeats of the same badge (Weekend League wins, Ever Present months): dates newest first. */
  editions: Array<{ ref: string; at: string | null; params: Record<string, string> }>;
  /** Toward the next grade (absent at the top grade or when the rule has no count). */
  progress: { value: number; target: number } | null;
  locked: boolean;
  unseen: boolean;
}

export interface Cabinet {
  enabled: boolean;
  badges: CabinetBadge[];
  /** Badge families designed but not live yet (their source isn't built). */
  coming: string[];
  tier: { grade: number; count: number; next: number | null };
  streak: { current: number; best: number };
  almostThere: CabinetBadge[];
  titles: { owned: OwnedTitle[]; locked: Array<{ id: string; seal: TitleSeal }> };
  pins: string[];
}

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const placeGrade = (place: number) => (place === 1 ? 3 : place === 2 ? 2 : 1);

/** The member's cabinet (badges/me). Catches derived badges up first and freezes shown Classics. */
export async function cabinetFor(userId: string): Promise<Cabinet> {
  if (!badgesVisible()) {
    return { enabled: false, badges: [], coming: [], tier: { grade: 0, count: 0, next: CABINET_TIERS[0] }, streak: { current: 0, best: 0 }, almostThere: [], titles: { owned: [], locked: [] }, pins: [] };
  }
  if (badgesProjecting()) await refreshDerived(userId);
  const shown = await achievementsService.listForUser(userId).catch(() => [] as Shown);
  const records = await earnedRecords(userId, { capture: true, shown });
  const [counters, streak, days, distinct, seen, rewards, loadout] = await Promise.all([
    badgesRepo.countersFor(userId),
    streakFacts(undefined, userId),
    gameDays(undefined, userId),
    distinctBadgeCount(undefined, userId),
    badgesRepo.seenRefs(userId),
    rewardsState(userId).catch(() => null),
    sql<Array<{ pinned_badges: string[] | null }>>`SELECT pinned_badges FROM user_profile_loadouts WHERE user_id = ${userId}`,
  ]);
  const badges: CabinetBadge[] = [];

  // Classics.
  for (const id of CLASSIC_IDS) {
    const held = records.legacy.get(id);
    const progress = shown.find((a) => a.id === id);
    badges.push({
      ref: held ? `legacy:${id}` : null, badge: id, family: 'classics', grade: 0, maxGrade: 0, params: {},
      earnedAt: iso(held?.unlockedAt), editions: [],
      progress: !held && progress ? { value: progress.progress, target: progress.target } : null,
      locked: !held, unseen: Boolean(held) && !seen.has(`legacy:${id}`),
    });
  }

  // Events, one badge per kind and place, editions stacked.
  const groups = new Map<string, EarnedRecords['events']>();
  for (const e of records.events) {
    const k = eventKindOf(e.event_slug)!;
    const key = `${k.kind}:${e.place}`;
    groups.set(key, [...(groups.get(key) ?? []), e]);
  }
  for (const [key, rows] of groups) {
    const [kind, place] = key.split(':') as [EventKind, string];
    const first = rows[0]!;
    badges.push({
      ref: `event:${first.id}`, badge: kind, family: 'events', grade: placeGrade(Number(place)), maxGrade: 3, params: { place, ...eventKindOf(first.event_slug)!.params },
      earnedAt: iso(first.awarded_at),
      editions: rows.map((r) => ({ ref: `event:${r.id}`, at: iso(r.awarded_at), params: eventKindOf(r.event_slug)!.params })),
      progress: null, locked: false, unseen: rows.some((r) => !seen.has(`event:${r.id}`)),
    });
  }

  // Grants (one per badge and scope; month editions of Ever Present stacked).
  const counterOf = (key: string, scope = '') => counters.find((c) => c.badge_key === key && c.scope_key === scope);
  const progressOf = (key: string, scope: string, grade: number): CabinetBadge['progress'] => {
    const def = BADGE_BY_KEY.get(key)!;
    if (grade >= def.thresholds.length) return null;
    const target = def.thresholds[grade]!;
    switch (key) {
      case 'perfect_match':
      case 'comeback':
      case 'perfect_ten':
        return { value: counterOf(key)?.count ?? 0, target };
      case 'specialist': {
        const c = counterOf(key, scope);
        return { value: c?.answered ?? 0, target: grade === 0 ? SPECIALIST_BRONZE.faced : SPECIALIST_SILVER.faced };
      }
      case 'on_fire':
        return { value: streak.best, target };
      case 'mastery':
        return { value: days.get(scope.replace(/^game:/, '')) ?? 0, target };
      case 'all_rounder':
        return { value: days.size, target };
      case 'cabinet':
        return { value: distinct, target };
      case 'utility_player':
        return { value: records.grants.filter((g) => g.badge_key === 'mastery').length, target };
      case 'professor':
        return { value: records.grants.filter((g) => g.badge_key === 'specialist' && g.grade >= 2).length, target };
      default:
        return null;
    }
  };
  const everPresent = records.grants.filter((g) => g.badge_key === 'ever_present');
  for (const g of records.grants) {
    const def = BADGE_BY_KEY.get(g.badge_key);
    if (!def || !showsAsBadge(g.badge_key)) continue;
    if (g.badge_key === 'ever_present' && g !== everPresent[everPresent.length - 1]) continue;
    badges.push({
      ref: `grant:${g.id}`, badge: g.badge_key, family: def.family, grade: g.grade, maxGrade: def.thresholds.length, params: scopeParams(g.scope_key),
      earnedAt: iso(g.granted_at),
      editions: g.badge_key === 'ever_present' ? everPresent.map((e) => ({ ref: `grant:${e.id}`, at: iso(e.granted_at), params: scopeParams(e.scope_key) })).reverse() : [],
      progress: progressOf(g.badge_key, g.scope_key, g.grade), locked: false, unseen: g.seen_at === null,
    });
  }

  // Locked live badges (unscoped ones; scoped families show what is in progress).
  const has = (key: string) => records.grants.some((g) => g.badge_key === key);
  for (const def of BADGE_DEFS) {
    if ((def.source !== 'facts' && def.source !== 'derived') || !showsAsBadge(def.key)) continue;
    if (def.scope === 'season' || def.scope === 'month' || has(def.key)) continue;
    if (def.scope === 'category') {
      for (const c of counters.filter((c) => c.badge_key === 'specialist' && c.answered > 0)) {
        if (records.grants.some((g) => g.badge_key === 'specialist' && g.scope_key === c.scope_key)) continue;
        badges.push({ ref: null, badge: def.key, family: def.family, grade: 0, maxGrade: 2, params: scopeParams(c.scope_key), earnedAt: null, editions: [], progress: progressOf(def.key, c.scope_key, 0), locked: true, unseen: false });
      }
      continue;
    }
    if (def.scope === 'game') {
      for (const [game] of days) {
        if (records.grants.some((g) => g.badge_key === 'mastery' && g.scope_key === `game:${game}`)) continue;
        badges.push({ ref: null, badge: def.key, family: def.family, grade: 0, maxGrade: 3, params: { game }, earnedAt: null, editions: [], progress: progressOf(def.key, `game:${game}`, 0), locked: true, unseen: false });
      }
      continue;
    }
    badges.push({ ref: null, badge: def.key, family: def.family, grade: 0, maxGrade: def.thresholds.length, params: {}, earnedAt: null, editions: [], progress: progressOf(def.key, '', 0), locked: true, unseen: false });
  }

  const almostThere = badges
    .filter((b) => b.progress && b.progress.target > 0 && b.progress.value < b.progress.target && b.badge !== 'cabinet')
    .sort((a, b) => b.progress!.value / b.progress!.target - a.progress!.value / a.progress!.target)
    .slice(0, 3);
  const tierGrade = records.grants.find((g) => g.badge_key === 'cabinet')?.grade ?? 0;
  const owned = ownedTitles(records);
  await nameCategories([...badges.map((b) => b.params), ...owned.map((t) => t.params)]);
  const ownedIds = new Set(owned.map((t) => t.id));
  return {
    enabled: true,
    badges,
    coming: [...new Set(BADGE_DEFS.filter((d) => d.source === 'hook' && familyOffered(d.family)).map((d) => d.key))],
    tier: { grade: tierGrade, count: distinct, next: CABINET_TIERS[tierGrade] ?? null },
    streak: { current: rewards?.streak.days ?? 0, best: streak.best },
    almostThere,
    titles: { owned, locked: TITLE_DEFS.filter((t) => t.source.kind !== 'pending' && familyOffered(t.group) && !ownedIds.has(t.id)).map((t) => ({ id: t.id, seal: t.seal })) },
    pins: effectivePins(loadout[0]?.pinned_badges ?? null, records),
  };
}

/** Earned badges only, for anyone's profile (the target rule is checked by the caller). */
export async function publicBadgesFor(userId: string, read?: EarnedRecords): Promise<{ badges: BadgeSummary[]; tier: { grade: number; count: number } }> {
  if (!badgesVisible()) return { badges: [], tier: { grade: 0, count: 0 } };
  const records = read ?? await earnedRecords(userId);
  const badges: BadgeSummary[] = [
    ...[...records.legacy.keys()].map((id) => ({ ref: `legacy:${id}`, badge: id, family: 'classics' as const, grade: 0, params: {} })),
    ...records.events.flatMap((e) => summarize({ kind: 'event', user_id: userId, ref: e.id, a: e.event_slug, b: null, n: e.place, until: null }) ?? []),
    ...records.grants.filter((g) => showsAsBadge(g.badge_key)).flatMap((g) => summarize({ kind: 'grant', user_id: userId, ref: g.id, a: g.badge_key, b: g.scope_key, n: g.grade, until: g.valid_until }) ?? []),
  ];
  await nameCategories(badges.map((b) => b.params));
  return { badges, tier: { grade: records.grants.find((g) => g.badge_key === 'cabinet')?.grade ?? 0, count: await distinctBadgeCount(undefined, userId) } };
}

export { titleMatches };
