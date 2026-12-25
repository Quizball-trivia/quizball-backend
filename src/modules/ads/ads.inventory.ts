/**
 * Inventory: the real traffic behind every price and estimate. Derived from the HQ analytics snapshot the backend
 * already loads for the analytics board (overview-v2); gameplay tables are never queried for traffic.
 */
import type { Overview } from '../analytics-board/overview-contract.js';
import { addDays, georgiaToday } from '../analytics-board/analytics-board.days.js';
import type { Base, Inventory, Market } from './ads.types.js';

/** Constants of 25 Dec 2026, used until a snapshot has been read. */
const FALLBACK_WEEK: Record<string, number> = { tr: 8030, br: 5580, gb: 4004, es: 2887, ar: 2895, us: 2763, in: 3086, ge: 2328, de: 1527 };
const FALLBACK_MONTH: Record<string, number> = { tr: 21213, br: 17063, gb: 12156, es: 10755, ar: 8239, us: 7951, in: 6368, ge: 4856, de: 4023 };
const FALLBACK_ISO: Record<string, string> = { tr: 'TR', br: 'BR', gb: 'GB', es: 'ES', ar: 'AR', us: 'US', in: 'IN', ge: 'GE', de: 'DE' };
const FALLBACK_DAILY: Array<[string, number]> = [
  ['2026-12-01', 5866], ['2026-12-02', 5769], ['2026-12-03', 5264], ['2026-12-04', 4922], ['2026-12-05', 3600],
  ['2026-12-06', 3846], ['2026-12-07', 4993], ['2026-12-08', 5319], ['2026-12-09', 5349], ['2026-12-10', 5647],
  ['2026-12-11', 9491], ['2026-12-12', 8665], ['2026-12-13', 7874], ['2026-12-14', 9208], ['2026-12-15', 10770],
  ['2026-12-16', 10182], ['2026-12-17', 10427], ['2026-12-18', 10758], ['2026-12-19', 8342], ['2026-12-20', 7984],
  ['2026-12-21', 9325], ['2026-12-22', 10848], ['2026-12-23', 10997], ['2026-12-24', 10840], ['2026-12-25', 9103],
];
const FALLBACK_BASES: Record<Base, number> = { board: 66756, kickoff: 28412, queue: 53847, result: 83461, home: 132849, daily: 59283 };
const FALLBACK_VISITORS7 = 53168;
const FALLBACK_VISITORS30 = 143578;

function withRow(listed: Record<string, number>, total: number): Record<string, number> {
  const sum = Object.values(listed).reduce((a, b) => a + b, 0);
  return { ...listed, row: Math.max(0, total - sum) };
}

function shares(weekVisitors: Record<string, number>, visitors7: number): Record<string, number> {
  const out: Record<string, number> = {};
  let listed = 0;
  for (const [code, visitors] of Object.entries(weekVisitors)) {
    if (code === 'row') continue;
    out[code] = visitors7 > 0 ? visitors / visitors7 : 0;
    listed += out[code];
  }
  out.row = Math.max(0, 1 - listed);
  return out;
}

/** The built-in inventory: the page-view series is unknown for it, so `pageviews` is 0 in `daily`. */
export function fallbackInventory(): Inventory {
  const weekVisitors = withRow(FALLBACK_WEEK, FALLBACK_VISITORS7);
  return {
    asOf: '2026-12-25T00:00:00.000Z',
    source: 'fallback',
    visitors7: FALLBACK_VISITORS7,
    visitors30: FALLBACK_VISITORS30,
    views7: 805095,
    views30: 2045362,
    daily: FALLBACK_DAILY.map(([date, visitors]) => ({ date, visitors, pageviews: 0 })),
    countries30: Object.entries(FALLBACK_MONTH).map(([code, visitors]) => ({ country: FALLBACK_ISO[code], visitors })),
    countries7: Object.entries(FALLBACK_WEEK).map(([code, visitors]) => ({ country: FALLBACK_ISO[code], visitors })),
    weekVisitors,
    monthVisitors: withRow(FALLBACK_MONTH, FALLBACK_VISITORS30),
    share: shares(weekVisitors, FALLBACK_VISITORS7),
    bases: { ...FALLBACK_BASES },
  };
}

/** Visitors per listed market. A market missing from the snapshot's top countries keeps its last known figure, capped
 *  by the smallest country the snapshot does list (it must be smaller than that one, or it would be on the list). */
function perMarket(
  markets: Market[],
  countries: Array<{ country: string; visitors: number }>,
  total: number,
  previous: Record<string, number>,
): Record<string, number> {
  const byIso = new Map(countries.map((c) => [c.country.toUpperCase(), c.visitors]));
  const floor = countries.length > 0 ? Math.min(...countries.map((c) => c.visitors)) : 0;
  const listed: Record<string, number> = {};
  for (const market of markets) {
    if (!market.iso) continue;
    listed[market.code] = byIso.get(market.iso.toUpperCase()) ?? Math.min(previous[market.code] ?? 0, floor);
  }
  return withRow(listed, total);
}

/** Weekly volumes by placement base from games started by mode over the last 7 complete days. */
export function weeklyBases(overview: Overview, previous: Record<Base, number>): Record<Base, number> {
  const today = georgiaToday(new Date(overview.computedAt));
  const from = addDays(today, -7);
  const byMode = new Map<string, number>();
  for (const row of overview.core.games) {
    if (row.day >= from && row.day < today) byMode.set(row.mode, (byMode.get(row.mode) ?? 0) + row.games);
  }
  const mode = (name: string) => byMode.get(name) ?? 0;
  const rooms = [...byMode.entries()].filter(([name]) => name.startsWith('room_'));
  const kickoff = mode('ranked') + mode('friendly') + mode('room_zone_match') + mode('duel');
  // Rooms on a stadium stage: every room game but the one already counted as Kick Off and the draft, which has no stage.
  const stageRooms = rooms.filter(([name]) => name !== 'room_zone_match' && name !== 'room_draft').reduce((a, [, n]) => a + n, 0);
  const board = kickoff + mode('grid') + stageRooms;
  const home = overview.website[7].topPages.find((p) => p.path === '/play')?.views;
  return {
    kickoff,
    board,
    queue: mode('ranked') + mode('grid') + mode('auction'),
    // Every finished match has a result screen.
    result: kickoff + mode('grid') + mode('auction') + stageRooms + mode('room_draft'),
    daily: mode('daily'),
    home: home ?? previous.home,
  };
}

/**
 * The inventory a snapshot describes, or null when the snapshot cannot carry prices (no visitors, or no games on the
 * boards): the last good inventory is kept then.
 */
export function deriveInventory(overview: Overview, markets: Market[], previous: Inventory): Inventory | null {
  const week = overview.website[7];
  const month = overview.website[30];
  const visitors7 = week.funnel.visitors;
  const visitors30 = month.funnel.visitors;
  const bases = weeklyBases(overview, previous.bases);
  if (visitors7 <= 0 || visitors30 <= 0 || bases.board <= 0) return null;
  const weekVisitors = perMarket(markets, week.topCountries, visitors7, previous.weekVisitors);
  return {
    asOf: overview.computedAt,
    source: 'snapshot',
    visitors7,
    visitors30,
    views7: week.visitorsByDay.reduce((a, d) => a + d.pageviews, 0),
    views30: month.visitorsByDay.reduce((a, d) => a + d.pageviews, 0),
    daily: month.visitorsByDay.slice(-30).map((d) => ({ date: d.date, visitors: d.visitors, pageviews: d.pageviews })),
    countries30: month.topCountries.map((c) => ({ country: c.country, visitors: c.visitors })),
    countries7: week.topCountries.map((c) => ({ country: c.country, visitors: c.visitors })),
    weekVisitors,
    monthVisitors: perMarket(markets, month.topCountries, visitors30, previous.monthVisitors),
    share: shares(weekVisitors, visitors7),
    bases,
  };
}

/** A stored inventory is used only when it has every number the maths reads. */
export function isInventory(value: unknown): value is Inventory {
  if (!value || typeof value !== 'object') return false;
  const v = value as Partial<Inventory>;
  const numbers = [v.visitors7, v.visitors30, v.views7, v.views30];
  return typeof v.asOf === 'string'
    && numbers.every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0)
    && Array.isArray(v.daily) && Array.isArray(v.countries7) && Array.isArray(v.countries30)
    && !!v.share && !!v.weekVisitors && !!v.monthVisitors && !!v.bases
    && (['board', 'queue', 'result', 'daily', 'home', 'kickoff'] as const).every((b) => typeof v.bases?.[b] === 'number');
}
