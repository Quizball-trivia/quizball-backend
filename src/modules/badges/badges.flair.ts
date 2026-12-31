import { createHash, createHmac } from 'node:crypto';
import { config } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { zoneCategoryCatalog } from '../room/games/zone-match/zone-match.categories.js';
import { BOT_CELEBRATIONS, BOT_TIFOS } from '../room/games/zone-match/zone-match.loadouts.js';
import { ZONE_MATCH_GAME } from '../store/store.types.js';
import { isSeason3ItemsEnabled } from '../store/game-items.js';
import { BADGE_BY_KEY, CLASSIC_IDS, badgesVisible, eventKindOf, type BadgeFamily } from './badges.definitions.js';
import { isUuid } from './badges.repo.js';
import { TITLE_BY_ID, type TitleSeal } from './badges.titles.js';

/**
 * One batched reader of what a player wears besides the avatar kit (docs/season3/BADGES-TITLES-FRAMES-BUILD-PLAN.md §5):
 * the frame with its stamp, the earned title, the pinned badges, the home stadium. Two queries for any number of players: the loadouts
 * (joined to the users for the target rule), then one owner-bound union over every record they point at. Anything
 * revoked, expired, no longer owned or not matching the rule is dropped on read.
 */

export type FrameKind = 'store' | 'wl' | 'season';
export interface FlairStamp { ref: string; kind: 'wl' | 'season'; params: Record<string, string | number> }
export interface FlairFrame { item: string; kind: FrameKind; stamp: FlairStamp | null }
export interface FlairTitle { id: string; seal: TitleSeal; params: Record<string, string>; validUntil: string | null }
export interface BadgeSummary {
  ref: string;
  badge: string;
  family: BadgeFamily;
  /** 0 = a single badge (Classics); 1–3 bronze/silver/gold; cabinet 1–4. Events: 1st = 3, 2nd = 2, 3rd = 1. */
  grade: number;
  params: Record<string, string>;
}
export interface Flair {
  frame: FlairFrame | null;
  title: FlairTitle | null;
  pins: BadgeSummary[];
  /** The equipped home stadium's itemId, only while owned and items are on; absent = the free default. */
  stadium?: string | null;
  /** Equipped and owned ball. Omitted for the free Classic ball. */
  ball?: string;
}

export const EMPTY_FLAIR: Flair = { frame: null, title: null, pins: [] };
/** Pinned until the player chooses (IDENTITY §5.2); the reader still checks it is held. */
const DEFAULT_PIN = 'legacy:debut_match';

const BOT_FRAME_PERCENT = 25;
const ACTIVE_FRAMES_MS = 5 * 60_000;
let activeFrames: { at: number; items: string[] } | null = null;

/** The store frames on sale now (never earned frames, never the club-colour ones): what a bot may wear. Cached. */
export async function activeStoreFrames(): Promise<string[]> {
  if (activeFrames && Date.now() - activeFrames.at < ACTIVE_FRAMES_MS) return activeFrames.items;
  const rows = await sql<Array<{ item: string }>>`
    SELECT metadata->>'itemId' AS item FROM store_products
    WHERE type = 'cosmetic' AND is_active AND metadata->>'game' = 'profile' AND metadata->>'slot' = 'frame'
      AND metadata->>'itemId' NOT LIKE 'frame_club%'
    ORDER BY slug`;
  activeFrames = { at: Date.now(), items: rows.map((r) => r.item) };
  return activeFrames.items;
}
export const resetActiveFramesForTests = () => {
  activeFrames = null;
};

/** The same answer on every replica and screen for one bot (given the same frames on sale). */
export function botFrame(userId: string, onSale: readonly string[]): string | null {
  if (onSale.length === 0) return null;
  const h = createHash('sha256').update(`bot-frame:${userId}`).digest();
  if (h[0]! % 100 >= BOT_FRAME_PERCENT) return null;
  return onSale[h.readUInt16BE(1) % onSale.length]!;
}

/** The season-end frame a season_tier grant of this grade (1 = Academy … 11 = GOAT) gave. */
export const SEASON_FRAME_KEYS = ['academy', 'youth_prospect', 'reserve', 'bench', 'rotation', 'starting11', 'key_player', 'captain', 'world_class', 'legend', 'goat'] as const;
export const seasonFrameOfGrade = (grade: number): string | null => (SEASON_FRAME_KEYS[grade - 1] ? `frame_season_${SEASON_FRAME_KEYS[grade - 1]}` : null);

export const frameKindOf = (item: string): FrameKind =>
  item.startsWith('frame_wl_') ? 'wl' : item.startsWith('frame_season_') ? 'season' : 'store';

const placeGrade = (place: number) => (place === 1 ? 3 : place === 2 ? 2 : 1);

// Both queries use u for the player and g for their Zone Match loadout.
const publicPlayer = () => sql`NOT (u.is_guest OR u.partner_slug IS NOT NULL OR u.role = 'partner_staff' OR u.is_banned
                  OR u.is_deleted OR u.deleted_at IS NOT NULL OR u.pending_deletion_at IS NOT NULL)`;
const undressedBot = () => sql`(u.is_ai AND g.user_id IS NULL)`;
const ownedBall = () => sql`CASE WHEN g.ball IS NOT NULL AND g.ball <> 'classic' AND EXISTS (
               SELECT 1 FROM user_inventory ui JOIN store_products p ON p.id = ui.product_id
               WHERE ui.user_id = u.id AND ui.quantity > 0 AND p.type = 'cosmetic'
                 AND p.metadata->>'game' = g.game AND p.metadata->>'slot' = 'ball'
                 AND p.metadata->>'itemId' = g.ball
             ) THEN g.ball END`;
// The free defaults are no products, so an equipped default reads as null (the screen draws its own free one).
const ownedCelebration = () => sql`CASE WHEN g.celebration IS NOT NULL AND EXISTS (
               SELECT 1 FROM user_inventory ui JOIN store_products p ON p.id = ui.product_id
               WHERE ui.user_id = u.id AND ui.quantity > 0 AND p.type = 'cosmetic'
                 AND p.metadata->>'game' = g.game AND p.metadata->>'slot' = 'celebration'
                 AND p.metadata->>'itemId' = g.celebration
             ) THEN g.celebration END`;
const ownedTifo = () => sql`CASE WHEN g.tifo IS NOT NULL AND EXISTS (
               SELECT 1 FROM user_inventory ui JOIN store_products p ON p.id = ui.product_id
               WHERE ui.user_id = u.id AND ui.quantity > 0 AND p.type = 'cosmetic'
                 AND p.metadata->>'game' = g.game AND p.metadata->>'slot' = 'tifo'
                 AND p.metadata->>'itemId' = g.tifo
             ) THEN g.tifo END`;

interface LoadoutRow {
  id: string;
  eligible: boolean;
  /** A computer player nobody dressed (a match-only one): it gets a made-up look; a dressed one is read like anyone. */
  undressed_bot: boolean;
  frame: string | null;
  title_id: string | null;
  title_ref: string | null;
  pinned_badges: string[] | null;
  frame_item: string | null;
  frame_stamp_ref: string | null;
  stadium_item: string | null;
  ball_item: string | null;
}

interface RecordRow {
  kind: 'grant' | 'event' | 'legacy' | 'wl' | 'own' | 'stadium';
  user_id: string;
  ref: string;
  a: string | null;
  b: string | null;
  n: number | null;
  until: Date | null;
}

type Ref = { kind: 'grant' | 'event' | 'legacy' | 'wl'; id: string };
function parseRef(ref: string | null | undefined): Ref | null {
  if (!ref) return null;
  const i = ref.indexOf(':');
  const kind = ref.slice(0, i);
  const id = ref.slice(i + 1);
  if (kind === 'grant' || kind === 'event') return isUuid(id) ? { kind, id } : null;
  if (kind === 'wlreceipt') return isUuid(id) ? { kind: 'wl', id } : null;
  if (kind === 'legacy') return (CLASSIC_IDS as readonly string[]).includes(id) ? { kind, id } : null;
  return null;
}

/** What a grant's scope names, as display params. */
export function scopeParams(scope: string): Record<string, string> {
  if (scope.startsWith('zone_match:')) return { category: scope.slice('zone_match:'.length) };
  const award = /^award:S(\d+):([a-z][a-z0-9_]*)(?::([A-Za-z0-9_]+))?$/.exec(scope);
  if (award) return { season: award[1]!, award: award[2]!, ...(award[3] ? { scope: award[3] } : {}) };
  const topFan = /^topfan:(.+):(\d{4}-\d{2})$/.exec(scope);
  if (topFan) return { game: topFan[1]!, month: topFan[2]! };
  if (scope.startsWith('game:')) return { game: scope.slice(5) };
  if (/^S\d+$/.test(scope)) return { season: scope.slice(1) };
  if (scope.startsWith('M:')) return { month: scope.slice(2) };
  return {};
}

async function categoryNames(ids: string[]): Promise<Map<string, Record<string, string>>> {
  if (ids.length === 0) return new Map();
  try {
    const catalog = await zoneCategoryCatalog.get();
    return new Map([...catalog.categories, ...(catalog.own ?? [])].filter((c) => ids.includes(c.id)).map((c) => [c.id, c.name]));
  } catch (error) {
    logger.warn({ err: error }, 'Flair: category names not loaded');
    return new Map();
  }
}

/** Summaries of owner-bound records, keyed `<userId>|<ref>`. */
export function summarize(row: RecordRow): BadgeSummary | null {
  if (row.kind === 'grant') {
    const def = BADGE_BY_KEY.get(row.a ?? '');
    if (!def) return null;
    return { ref: `grant:${row.ref}`, badge: def.key, family: def.family, grade: row.n ?? 1, params: scopeParams(row.b ?? '') };
  }
  if (row.kind === 'event') {
    const event = eventKindOf(row.a ?? '');
    if (!event) return null;
    return { ref: `event:${row.ref}`, badge: event.kind, family: 'events', grade: placeGrade(row.n ?? 3), params: event.params };
  }
  if (row.kind === 'legacy') return { ref: `legacy:${row.ref}`, badge: row.ref, family: 'classics', grade: 0, params: {} };
  return null;
}

/** Does this record satisfy the title's rule? */
export function titleMatches(titleId: string, summary: BadgeSummary, place?: number): boolean {
  const def = TITLE_BY_ID.get(titleId);
  if (!def) return false;
  const s = def.source;
  switch (s.kind) {
    case 'grant':
      return summary.ref.startsWith('grant:') && summary.badge === s.badge && summary.grade >= s.minGrade && (s.maxGrade === undefined || summary.grade <= s.maxGrade);
    case 'legacy':
      return summary.ref === `legacy:${s.achievement}`;
    case 'event':
      return summary.ref.startsWith('event:') && summary.badge === s.event && place !== undefined && s.places.includes(place);
    case 'pending':
      return false;
  }
}

export const profileFlairService = {
  /**
   * Flair for these players. `pins`: 3 on profiles, 1 everywhere else (the match-card badge). Players not found, or
   * not a public target (guest, partner, staff, inactive, banned), get the empty flair.
   */
  async forUsers(userIds: readonly string[], opts: { pins: 1 | 3 } = { pins: 1 }): Promise<Map<string, Flair>> {
    const ids = [...new Set(userIds)].filter(isUuid);
    const out = new Map<string, Flair>(ids.map((id) => [id, EMPTY_FLAIR]));
    const itemsOn = isSeason3ItemsEnabled();
    const badgesOn = badgesVisible();
    if (ids.length === 0 || (!itemsOn && !badgesOn)) return itemsOn || badgesOn ? out : withWlFramesOnly(ids, out);

    const loadouts = await sql<LoadoutRow[]>`
      SELECT u.id, ${undressedBot()} AS undressed_bot, u.avatar_customization->>'frame' AS frame,
             ${publicPlayer()} AS eligible,
             l.title_id, l.title_ref, l.pinned_badges, l.frame_item, l.frame_stamp_ref, l.stadium_item,
             ${ownedBall()} AS ball_item
      FROM users u LEFT JOIN user_profile_loadouts l ON l.user_id = u.id
      LEFT JOIN user_game_loadouts g ON ${itemsOn} AND g.user_id = u.id AND g.game = ${ZONE_MATCH_GAME}
      WHERE u.id = ANY(${ids}::uuid[])`;

    const want = { grant: [] as Array<[string, string]>, event: [] as Array<[string, string]>, legacy: [] as Array<[string, string]>, wl: [] as Array<[string, string]>, own: [] as Array<[string, string]>, stadium: [] as Array<[string, string]> };
    for (const l of loadouts) {
      if (!l.eligible || l.undressed_bot) continue;
      if (l.frame) want.own.push([l.id, l.frame]);
      if (itemsOn && l.stadium_item) want.stadium.push([l.id, l.stadium_item]);
      const refs = [
        ...(badgesOn ? [l.title_ref, ...(l.pinned_badges ?? [DEFAULT_PIN]).slice(0, opts.pins)] : []),
        l.frame && l.frame_item === l.frame ? l.frame_stamp_ref : null,
      ];
      for (const r of refs.map(parseRef)) if (r) want[r.kind].push([l.id, r.id]);
    }
    const col = (pairs: Array<[string, string]>, i: 0 | 1) => pairs.map((p) => p[i]);
    const records = await sql<RecordRow[]>`
      SELECT 'grant' AS kind, g.user_id, g.id::text AS ref, g.badge_key AS a, g.scope_key AS b, g.grade::int AS n, g.valid_until AS until
      FROM badge_grants g JOIN unnest(${col(want.grant, 0)}::uuid[], ${col(want.grant, 1)}::uuid[]) r(uid, id) ON g.id = r.id AND g.user_id = r.uid
      WHERE g.revoked_at IS NULL AND (g.valid_until IS NULL OR g.valid_until > now())
      UNION ALL
      SELECT 'event', e.user_id, e.id::text, e.event_slug, NULL, e.place, NULL
      FROM event_awards e JOIN unnest(${col(want.event, 0)}::uuid[], ${col(want.event, 1)}::uuid[]) r(uid, id) ON e.id = r.id AND e.user_id = r.uid
      UNION ALL
      SELECT 'legacy', r.uid, r.id, NULL, NULL, NULL, NULL
      FROM unnest(${col(want.legacy, 0)}::uuid[], ${col(want.legacy, 1)}::text[]) r(uid, id)
      WHERE EXISTS (SELECT 1 FROM user_achievements ua WHERE ua.user_id = r.uid AND ua.achievement_id = r.id AND ua.unlocked_at IS NOT NULL)
         OR EXISTS (SELECT 1 FROM legacy_badge_snapshot s WHERE s.user_id = r.uid AND s.achievement_id = r.id)
      UNION ALL
      SELECT 'wl', w.user_id, w.id::text, w.week_key::text, (w.items)::text, w.human_rank, NULL
      FROM wl_reward_receipts w JOIN unnest(${col(want.wl, 0)}::uuid[], ${col(want.wl, 1)}::uuid[]) r(uid, id) ON w.id = r.id AND w.user_id = r.uid
      WHERE w.status = 'granted'
      UNION ALL
      SELECT 'own', r.uid, r.item, NULL, NULL, NULL, NULL
      FROM unnest(${col(want.own, 0)}::uuid[], ${col(want.own, 1)}::text[]) r(uid, item)
      WHERE EXISTS (
        SELECT 1 FROM user_inventory ui JOIN store_products p ON p.id = ui.product_id
        WHERE ui.user_id = r.uid AND p.metadata->>'slot' = 'frame'
          AND ((p.type = 'avatar' AND p.metadata->>'avatarPartId' = r.item)
            OR (p.type = 'cosmetic' AND p.metadata->>'game' = 'profile' AND p.metadata->>'itemId' = r.item)))
      UNION ALL
      SELECT 'stadium', r.uid, r.item, NULL, NULL, NULL, NULL
      FROM unnest(${col(want.stadium, 0)}::uuid[], ${col(want.stadium, 1)}::text[]) r(uid, item)
      WHERE EXISTS (
        SELECT 1 FROM user_inventory ui JOIN store_products p ON p.id = ui.product_id
        WHERE ui.user_id = r.uid AND p.type = 'cosmetic' AND p.metadata->>'game' = 'profile' AND p.metadata->>'slot' = 'stadium'
          AND p.metadata->>'itemId' = r.item)`;

    const byKey = new Map(records.map((r) => [`${r.user_id}|${r.kind}|${r.ref}`, r]));
    const get = (userId: string, ref: string | null | undefined) => {
      const r = parseRef(ref);
      return r ? byKey.get(`${userId}|${r.kind}|${r.id}`) ?? null : null;
    };
    const categories = await categoryNames([...new Set(records.flatMap((r) => (r.kind === 'grant' && r.b?.startsWith('zone_match:') ? [r.b.slice(11)] : [])))]);

    const onSale = itemsOn && loadouts.some((l) => l.undressed_bot && l.eligible) ? await activeStoreFrames() : [];
    for (const l of loadouts) {
      if (!l.eligible) continue;
      if (l.undressed_bot) {
        const item = botFrame(l.id, onSale);
        out.set(l.id, { frame: item ? { item, kind: 'store', stamp: null } : null, title: null, pins: [] });
        continue;
      }
      let frame: FlairFrame | null = null;
      if (l.frame && byKey.has(`${l.id}|own|${l.frame}`)) {
        const kind = frameKindOf(l.frame);
        if (kind !== 'store' || itemsOn) {
          const stampRow = l.frame_item === l.frame ? get(l.id, l.frame_stamp_ref) : null;
          frame = { item: l.frame, kind, stamp: badgesOn && stampRow ? stampOf(stampRow, l.frame) : null };
        }
      }
      let title: FlairTitle | null = null;
      const pins: BadgeSummary[] = [];
      if (badgesOn) {
        const titleRow = l.title_id ? get(l.id, l.title_ref) : null;
        const titleSummary = titleRow ? summarize(titleRow) : null;
        if (l.title_id && titleRow && titleSummary && titleMatches(l.title_id, titleSummary, titleRow.kind === 'event' ? titleRow.n ?? undefined : undefined)) {
          title = { id: l.title_id, seal: TITLE_BY_ID.get(l.title_id)!.seal, params: withNames(titleSummary.params, categories), validUntil: titleRow.until ? titleRow.until.toISOString() : null };
        }
        for (const ref of (l.pinned_badges ?? [DEFAULT_PIN]).slice(0, opts.pins)) {
          const row = get(l.id, ref);
          const summary = row ? summarize(row) : null;
          if (summary) pins.push({ ...summary, params: withNames(summary.params, categories) });
        }
      }
      const stadium = l.stadium_item && byKey.has(`${l.id}|stadium|${l.stadium_item}`) ? l.stadium_item : null;
      out.set(l.id, { frame, title, pins, ...(stadium && { stadium }), ...(itemsOn && l.ball_item && { ball: l.ball_item }) });
    }
    return out;
  },

  async forUser(userId: string, opts: { pins: 1 | 3 } = { pins: 3 }): Promise<Flair> {
    return (await this.forUsers([userId], opts)).get(userId) ?? EMPTY_FLAIR;
  },
};

/** Names the Quiz Match categories in these params lists (cabinet, titles, public badges), in place. */
export async function nameCategories(lists: Array<Record<string, string>>): Promise<void> {
  const ids = [...new Set(lists.flatMap((p) => (p.category ? [p.category] : [])))];
  if (ids.length === 0) return;
  const names = await categoryNames(ids);
  for (const p of lists) Object.assign(p, withNames(p, names));
}

/** Category ids get their name in every language (the web picks one). */
function withNames(params: Record<string, string>, names: Map<string, Record<string, string>>): Record<string, string> {
  if (!params.category) return params;
  const name = names.get(params.category);
  return name ? { ...params, ...Object.fromEntries(Object.entries(name).map(([lang, text]) => [`category_${lang}`, text])) } : params;
}

/** A stamp only from the record that granted this very frame: a granted WL receipt holding it, or its season grant. */
function stampOf(row: RecordRow, item: string): FlairStamp | null {
  if (row.kind === 'wl') {
    let items: Array<{ avatarPartId?: string }> = [];
    try {
      items = JSON.parse(row.b ?? '[]') as typeof items;
    } catch {
      return null;
    }
    if (!items.some((i) => i.avatarPartId === item)) return null;
    return { ref: `wlreceipt:${row.ref}`, kind: 'wl', params: { date: row.a ?? '', place: row.n ?? 0 } };
  }
  if (row.kind === 'grant' && row.a === 'season_tier' && seasonFrameOfGrade(row.n ?? 0) === item) {
    const [season, game] = (row.b ?? '').split(':');
    return { ref: `grant:${row.ref}`, kind: 'season', params: { season: (season ?? '').replace(/^S/, ''), game: game ?? '', tier: row.n ?? 0 } };
  }
  return null;
}

/** Both gates off: only the Weekend League frames show, as today (no stamp, no title, no pins). */
async function withWlFramesOnly(ids: string[], out: Map<string, Flair>): Promise<Map<string, Flair>> {
  const rows = await sql<Array<{ id: string; frame: string | null }>>`
    SELECT id, avatar_customization->>'frame' AS frame FROM users
    WHERE id = ANY(${ids}::uuid[]) AND NOT (is_guest OR is_ai OR partner_slug IS NOT NULL OR is_banned OR is_deleted)`;
  for (const r of rows) if (r.frame && frameKindOf(r.frame) === 'wl') out.set(r.id, { frame: { item: r.frame, kind: 'wl', stamp: null }, title: null, pins: [] });
  return out;
}

/**
 * Board rows with each player's flair (pin 1, small title, frame + stamp), attached where the rows are loaded (a cache
 * fill), so a warm board costs nothing. Never fails the board: on an error the rows go without flair.
 */
export async function withFlair<T extends { userId: string }>(rows: T[]): Promise<Array<T & { flair?: Flair }>> {
  if (rows.length === 0 || (!isSeason3ItemsEnabled() && !badgesVisible())) return rows;
  try {
    const flair = await profileFlairService.forUsers(rows.map((r) => r.userId), { pins: 1 });
    return rows.map((r) => ({ ...r, flair: flair.get(r.userId) ?? EMPTY_FLAIR }));
  } catch (error) {
    logger.warn({ err: error }, 'Board flair not loaded');
    return rows;
  }
}

// Compact surfaces only need the ball, never the rest of the player's loadout.
export async function portraitBalls(ids: string[]): Promise<Map<string, string>> {
  if (!isSeason3ItemsEnabled() || !ids.length) return new Map();
  const players = [...new Set(ids.filter(isUuid))];
  if (!players.length) return new Map();
  try {
    const rows = await sql<Array<{ id: string; ball: string | null }>>`
      SELECT u.id, ${ownedBall()} AS ball
      FROM users u JOIN user_game_loadouts g ON g.user_id = u.id AND g.game = ${ZONE_MATCH_GAME}
      WHERE u.id = ANY(${players}::uuid[]) AND ${publicPlayer()}`;
    return new Map(rows.flatMap(({ id, ball }) => ball ? [[id, ball] as const] : []));
  } catch (error) {
    logger.warn({ err: error }, 'Player balls not loaded');
    return new Map();
  }
}

/** What a player brings onto a 3D set: only the bought items they equip and still own (a missing slot: the free one). */
export interface StageItems {
  ball?: string;
  celebration?: string;
  tifo?: string;
}

/**
 * A bot's set, the same on every replica and in every match for that bot: like an ordinary player's locker, the free
 * celebration and tifo about half the time, otherwise one of the cheaper ones (rarely a dear one), and the free ball.
 * Keyed with a server secret where there is one: the code is public, so an unkeyed hash of the seat's id would let anyone
 * work out which seats wear exactly a bot's set.
 */
export function botStageItems(userId: string): StageItems {
  // `||`: an optional key set to "" must fall through to the next secret, not to an unkeyed hash.
  const secret = config.GUEST_SIGNAL_HMAC_KEY || config.SUPABASE_SMS_HOOK_SECRET || config.SUPABASE_JWT_SECRET;
  const h = (secret ? createHmac('sha256', secret) : createHash('sha256')).update(`bot-stage:v1:${userId}`).digest();
  const cheapish = (ids: readonly string[], byte: number) => ids[Math.min(ids.length - 1, Math.floor(ids.length * (h[byte]! / 256) ** 2))]!;
  return {
    ...(h[0]! < 128 ? {} : { celebration: cheapish(BOT_CELEBRATIONS, 1) }),
    ...(h[2]! < 128 ? {} : { tifo: cheapish(BOT_TIFOS, 3) }),
  };
}

async function readStageItems(players: readonly string[]): Promise<Map<string, StageItems>> {
  const rows = await sql<Array<{ id: string; undressed_bot: boolean; ball: string | null; celebration: string | null; tifo: string | null }>>`
    SELECT u.id, ${undressedBot()} AS undressed_bot, ${ownedBall()} AS ball, ${ownedCelebration()} AS celebration, ${ownedTifo()} AS tifo
    FROM users u LEFT JOIN user_game_loadouts g ON g.user_id = u.id AND g.game = ${ZONE_MATCH_GAME}
    WHERE u.id = ANY(${players as string[]}::uuid[]) AND (u.is_ai OR ${publicPlayer()})`;
  const out = new Map<string, StageItems>();
  for (const r of rows) {
    const items: StageItems = r.undressed_bot
      ? botStageItems(r.id)
      : { ...(r.ball ? { ball: r.ball } : {}), ...(r.celebration ? { celebration: r.celebration } : {}), ...(r.tifo ? { tifo: r.tifo } : {}) };
    if (Object.keys(items).length) out.set(r.id, items);
  }
  return out;
}

const stagePlayers = (ids: readonly string[]) => [...new Set(ids.filter(isUuid))];

/** Each player's stage items (a bot nobody dressed: botStageItems; guests, partner players and the free-only: none). Never throws. */
export async function stageItems(ids: readonly string[]): Promise<Map<string, StageItems>> {
  const players = stagePlayers(ids);
  if (!isSeason3ItemsEnabled() || !players.length) return new Map();
  try {
    return await readStageItems(players);
  } catch (error) {
    logger.warn({ err: error }, 'Player stage items not loaded');
    return new Map();
  }
}

const MATCH_ITEMS_MAX = 2000;
const MATCH_ITEMS_WAIT_MS = 300;
interface MatchItemsEntry {
  pending: Promise<Map<string, StageItems>>;
  value: Map<string, StageItems> | null;
}
const matchItems = new Map<string, MatchItemsEntry>();

/**
 * A match's seats' stage items, read once per match and replica (snapshots are built on every move) and fixed for the
 * match, like flairForMatch. Only the snapshot that starts the read waits for it, and at most 300 ms; until it is in,
 * snapshots go without (a later one carries it). A failed read is dropped, so the next snapshot tries again. Never throws.
 */
export async function stageItemsForMatch(matchId: string, userIds: readonly string[]): Promise<Map<string, StageItems> | null> {
  const players = stagePlayers(userIds);
  if (players.length === 0 || !isSeason3ItemsEnabled()) return null;
  const key = `${matchId}|${players.sort().join(',')}`;
  const known = matchItems.get(key);
  if (known) {
    // Most recently used last: the oldest entry is the one dropped when the cache is full.
    matchItems.delete(key);
    matchItems.set(key, known);
    return known.value;
  }
  const entry: MatchItemsEntry = { pending: Promise.resolve(new Map()), value: null };
  entry.pending = readStageItems(players).then(
    (value) => (entry.value = value),
    (error: unknown) => {
      logger.warn({ err: error, matchId }, 'Match stage items not loaded');
      if (matchItems.get(key) === entry) matchItems.delete(key);
      return new Map<string, StageItems>();
    },
  );
  matchItems.set(key, entry);
  if (matchItems.size > MATCH_ITEMS_MAX) matchItems.delete(matchItems.keys().next().value!);
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), MATCH_ITEMS_WAIT_MS);
  });
  try {
    return await Promise.race([entry.pending, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Test hook: forget the cached match reads. */
export const resetStageItemsCache = () => matchItems.clear();

/** One player's flair for a "/me" row (null when switched off or on an error). */
export async function flairOrNull(userId: string): Promise<Flair | null> {
  if (!isSeason3ItemsEnabled() && !badgesVisible()) return null;
  return profileFlairService.forUser(userId, { pins: 1 }).catch(() => null);
}

const MATCH_FLAIR_MAX = 500;
const matchFlair = new Map<string, Promise<Map<string, Flair>>>();

/**
 * A match's seats' flair, read once per match and replica (snapshots are built often) and never awaited for longer than
 * `waitMs`: a seat whose flair isn't in yet goes without it (a later snapshot carries it). Never throws.
 */
export async function flairForMatch(matchId: string, userIds: readonly string[], waitMs = 300): Promise<Map<string, Flair> | null> {
  if (userIds.length === 0 || (!isSeason3ItemsEnabled() && !badgesVisible())) return null;
  const key = `${matchId}|${[...new Set(userIds)].sort().join(',')}`;
  let pending = matchFlair.get(key);
  if (!pending) {
    pending = profileFlairService.forUsers(userIds, { pins: 1 }).catch((error) => {
      logger.warn({ err: error, matchId }, 'Match flair not loaded');
      matchFlair.delete(key);
      return new Map<string, Flair>();
    });
    matchFlair.set(key, pending);
    if (matchFlair.size > MATCH_FLAIR_MAX) matchFlair.delete(matchFlair.keys().next().value!);
  }
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), waitMs);
  });
  try {
    return await Promise.race([pending, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
