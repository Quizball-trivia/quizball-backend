import { randomUUID } from 'node:crypto';
import { sql } from '../../db/index.js';
import { BADGE_BY_KEY, badgesVisible } from '../badges/badges.definitions.js';
import { nameCategories, scopeParams } from '../badges/badges.flair.js';
import { TITLE_BY_ID } from '../badges/badges.titles.js';
import { itemMetaOf } from '../items/items.meta.js';
import { placeOf, type CollectionEntry, type EarnPathView } from '../profile-items/collection.js';
import { isSeason3ItemsEnabled } from '../store/game-items.js';
import { unlockFeedActive, type UnlockKind } from './unlocks.record.js';
import { repairUnlocksFor } from './unlocks.repair.js';

/**
 * The read side of the unlock feed: one device claims a member's unseen unlocks, shows them and marks them seen, so a
 * moment plays once across devices. A claim older than two minutes (a tab closed mid-moment) may be taken again; each
 * claim carries a token, and only the holder of a row's current token can mark it seen.
 * Events whose record no longer stands (item gone, grant revoked or lowered, a newer grade of the same badge waiting)
 * are never handed out.
 */

export const CLAIM_LIMIT = 5;
export const STALE_CLAIM_MS = 2 * 60_000;

export interface UnlockDisplay {
  slug?: string;
  slot?: string;
  itemId?: string;
  rarity?: string | null;
  name?: Record<string, string>;
  source?: string | null;
  badge?: string;
  grade?: number;
  scope?: string;
  titleId?: string;
  titleRef?: string;
}

export interface UnlockView {
  id: string;
  kind: UnlockKind;
  ref: string;
  createdAt: string;
  display: UnlockDisplay;
  /** Shaped like a Collection entry, so the web draws it as the Collection does. */
  entry: CollectionEntry;
}

interface EventRow {
  id: string;
  kind: UnlockKind;
  ref: string;
  payload: Record<string, unknown>;
  created_at: Date;
}

/** Kinds shown now: items while Season 3 items are on, badges and titles while badges are shown. */
function liveKinds(): UnlockKind[] {
  return [...(isSeason3ItemsEnabled() ? (['item'] as const) : []), ...(badgesVisible() ? (['badge', 'title'] as const) : [])];
}

/** The record behind the event still stands (alias `e`). */
const stands = () => sql`(
  (e.kind = 'item' AND EXISTS (SELECT 1 FROM user_inventory ui WHERE ui.user_id = e.user_id AND ui.product_id::text = e.ref))
  OR (e.kind IN ('badge', 'title') AND EXISTS (
    SELECT 1 FROM badge_grants g
    WHERE g.id = (e.payload->>'grantId')::uuid AND g.user_id = e.user_id AND g.revoked_at IS NULL
      AND (g.valid_until IS NULL OR g.valid_until > now())
      AND g.grade >= COALESCE((e.payload->>'grade')::int, (e.payload->>'minGrade')::int, 1))
    AND NOT (e.kind = 'badge' AND EXISTS (
      SELECT 1 FROM unlock_events n
      WHERE n.user_id = e.user_id AND n.kind = 'badge' AND n.payload->>'grantId' = e.payload->>'grantId'
        AND (n.payload->>'grade')::int > (e.payload->>'grade')::int)))
)`;

/** How many unlocks are waiting (capped; for deciding whether to claim). */
export async function pendingUnlockCount(userId: string): Promise<{ enabled: boolean; count: number }> {
  if (!(await unlockFeedActive())) return { enabled: false, count: 0 };
  const kinds = liveKinds();
  if (kinds.length === 0) return { enabled: true, count: 0 };
  await repairUnlocksFor(userId);
  const [row] = await sql<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM (
      SELECT 1 FROM unlock_events e
      WHERE e.user_id = ${userId} AND e.seen_at IS NULL AND e.kind = ANY(${kinds}::text[])
        AND (e.claimed_at IS NULL OR e.claimed_at < now() - make_interval(secs => ${STALE_CLAIM_MS / 1000}))
        AND ${stands()}
      LIMIT 20
    ) x`;
  return { enabled: true, count: row?.n ?? 0 };
}

/**
 * Claims up to `limit` unseen unlocks, oldest first, for this device. Rows another claimer holds are skipped (never
 * waited on), so two devices never receive the same unlock while a claim is fresh.
 */
export interface UnlockClaimResult {
  enabled: boolean;
  /** Proves this device's claim to /seen; null when nothing was claimed. */
  claimToken: string | null;
  /** When another device may take these over (server time), and the same as a duration. */
  expiresAt: string | null;
  expiresInMs: number;
  events: UnlockView[];
}

export async function claimUnlocks(userId: string, opts: { limit?: number; staleMs?: number } = {}): Promise<UnlockClaimResult> {
  const staleMs = opts.staleMs ?? STALE_CLAIM_MS;
  const none = (enabled: boolean): UnlockClaimResult => ({ enabled, claimToken: null, expiresAt: null, expiresInMs: staleMs, events: [] });
  if (!(await unlockFeedActive())) return none(false);
  const kinds = liveKinds();
  if (kinds.length === 0) return none(true);
  // Claims follow a result or a waiting count: always repaired first (the count's repair is throttled).
  await repairUnlocksFor(userId, { force: true });
  const limit = Math.min(Math.max(1, Math.trunc(opts.limit ?? CLAIM_LIMIT)), 20);
  const token = randomUUID();
  const rows = await sql<Array<EventRow & { claimed_at: Date }>>`
    WITH claimed AS (
      UPDATE unlock_events SET claimed_at = now(), claim_token = ${token}
      WHERE id IN (
        SELECT e.id FROM unlock_events e
        WHERE e.user_id = ${userId} AND e.seen_at IS NULL AND e.kind = ANY(${kinds}::text[])
          AND (e.claimed_at IS NULL OR e.claimed_at < now() - make_interval(secs => ${staleMs / 1000}))
          AND ${stands()}
        ORDER BY e.created_at, e.id
        LIMIT ${limit}
        FOR UPDATE OF e SKIP LOCKED
      )
      RETURNING id, kind, ref, payload, created_at, claimed_at
    )
    SELECT * FROM claimed ORDER BY created_at, id`;
  if (rows.length === 0) return none(true);
  const views = await viewsOf(rows);
  // Nothing to draw (a product that no longer has a Collection place): settled now, never shown.
  const blank = rows.filter((r) => !views.has(r.id)).map((r) => r.id);
  if (blank.length > 0) await sql`UPDATE unlock_events SET seen_at = now() WHERE user_id = ${userId} AND id = ANY(${blank}::uuid[])`;
  const events = rows.flatMap((r) => views.get(r.id) ?? []);
  if (events.length === 0) return none(true);
  return {
    enabled: true,
    claimToken: token,
    expiresAt: new Date(rows[0]!.claimed_at.getTime() + staleMs).toISOString(),
    expiresInMs: staleMs,
    events,
  };
}

/**
 * Marks unlocks seen that this device still holds: the member's own rows under this claim token, and only while that
 * claim's lease still runs (an expired lease marks nothing, even if no other device has claimed the rows again yet).
 * A badge grade also marks its grant seen for the badge strip, never a grant that has risen above that grade since.
 */
export async function markUnlocksSeen(
  userId: string,
  ids: readonly string[],
  claimToken: string,
  opts: { leaseMs?: number } = {},
): Promise<{ enabled: boolean; seen: number }> {
  const leaseMs = opts.leaseMs ?? STALE_CLAIM_MS;
  if (!(await unlockFeedActive())) return { enabled: false, seen: 0 };
  if (ids.length === 0) return { enabled: true, seen: 0 };
  const [row] = await sql<Array<{ n: number }>>`
    WITH marked AS (
      UPDATE unlock_events SET seen_at = now()
      WHERE user_id = ${userId} AND id = ANY(${[...ids]}::uuid[]) AND claim_token = ${claimToken}::uuid AND seen_at IS NULL
        AND claimed_at >= now() - make_interval(secs => ${leaseMs / 1000})
      RETURNING kind, payload
    ), grants AS (
      UPDATE badge_grants g SET seen_at = now()
      FROM marked m
      WHERE m.kind = 'badge' AND g.id = (m.payload->>'grantId')::uuid AND g.user_id = ${userId}
        AND g.grade <= (m.payload->>'grade')::int AND g.seen_at IS NULL
      RETURNING 1
    )
    SELECT (SELECT count(*) FROM marked)::int AS n, (SELECT count(*) FROM grants) AS g`;
  return { enabled: true, seen: row?.n ?? 0 };
}

function pathView(meta: ReturnType<typeof itemMetaOf>): EarnPathView | null {
  const earn = meta.earn;
  if (!earn) return null;
  if (earn.source === 'badge') return { source: 'badge', badge: earn.badge, grade: earn.grade, target: BADGE_BY_KEY.get(earn.badge)?.thresholds[earn.grade - 1] ?? null, ...(earn.season ? { season: earn.season } : {}) };
  if (earn.source === 'road') return { source: 'road', level: earn.level, season: earn.season, target: earn.level };
  if (earn.source === 'season_tier') return { source: 'season_tier', tier: earn.tier, target: null };
  if (earn.source === 'ranked_wins') return { source: 'ranked_wins', wins: earn.wins, season: earn.season, target: earn.wins };
  return { source: 'event', event: earn.event, place: earn.place, target: null };
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const int = (v: unknown): number => (typeof v === 'number' && Number.isInteger(v) ? v : 0);

async function viewsOf(rows: readonly EventRow[]): Promise<Map<string, UnlockView>> {
  const out = new Map<string, UnlockView>();
  const productIds = rows.filter((r) => r.kind === 'item').map((r) => r.ref);
  const products = productIds.length === 0 ? [] : await sql<Array<{ id: string; slug: string; type: 'cosmetic' | 'avatar'; name: Record<string, string> | null; metadata: Record<string, unknown> }>>`
    SELECT id, slug, type, name, metadata FROM store_products WHERE id::text = ANY(${productIds}::text[])`;
  const byId = new Map(products.map((p) => [p.id, p]));
  const params: Array<Record<string, string>> = [];
  for (const r of rows) {
    const base = { id: r.id, kind: r.kind, ref: r.ref, createdAt: r.created_at.toISOString() };
    const p = r.payload ?? {};
    if (r.kind === 'item') {
      const product = byId.get(r.ref);
      const place = product ? placeOf(product) : null;
      if (!product || !place) continue;
      const meta = itemMetaOf(product.metadata);
      const name = product.name ?? {};
      out.set(r.id, {
        ...base,
        display: { slug: product.slug, slot: place.slot, itemId: place.itemId, rarity: meta.rarity, name, source: str(p.source) || null },
        entry: {
          key: `p:${product.slug}`, kind: 'item', slot: place.slot, owned: true, part: place.part, itemId: place.itemId, name, rarity: meta.rarity,
          earnedOnly: meta.acquire === 'earn', acquire: meta.acquire, path: pathView(meta),
        },
      });
      continue;
    }
    const badge = str(p.badge);
    const def = BADGE_BY_KEY.get(badge);
    if (!def) continue;
    const scope = str(p.scope);
    const grantRef = `grant:${str(p.grantId)}`;
    const scoped = scopeParams(scope);
    params.push(scoped);
    if (r.kind === 'badge') {
      const grade = int(p.grade);
      out.set(r.id, {
        ...base,
        display: { badge, grade, scope },
        entry: { key: `b:${grantRef}`, kind: 'badge', slot: 'badge', owned: true, rarity: null, earnedOnly: true, badge: { ref: grantRef, badge, family: def.family, grade, params: scoped } },
      });
      continue;
    }
    const title = TITLE_BY_ID.get(str(p.titleId));
    if (!title || title.source.kind !== 'grant') continue;
    const minGrade = title.source.minGrade;
    out.set(r.id, {
      ...base,
      display: { titleId: title.id, titleRef: grantRef, badge, grade: minGrade, scope },
      entry: {
        key: `t:${title.id}|${grantRef}`, kind: 'title', slot: 'title', owned: true, rarity: null, earnedOnly: true,
        title: { id: title.id, seal: title.seal, params: scoped },
        path: { source: 'badge', badge, grade: minGrade, target: def.thresholds[minGrade - 1] ?? null },
      },
    });
  }
  await nameCategories(params);
  return out;
}
