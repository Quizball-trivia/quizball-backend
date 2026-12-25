/**
 * What the game shows and what it reports back.
 *
 * `serve` answers from memory: one snapshot of every line running today (all markets), re-read at most once a minute.
 * `recordEvents` is public and unauthenticated, so it trusts nothing: ids must be lines running today in the caller's
 * market, counts are clamped, a viewable impression counts once per line per game session, and it never reports an
 * error back.
 */
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { viewerHash } from './ads.config.js';
import { getRateCard, inTx } from './ads.rate-card.js';
import type { EventsBody } from './ads.schemas.js';
import { creativeImageUrl } from './ads.storage.js';
import type { CampaignCard, CreativeSpec, Market } from './ads.types.js';
import { adsToday, weekStartOf } from './ads.weeks.js';

const SNAPSHOT_MS = 60_000;
const MAX_SECONDS_PER_EVENT = 600;
/** One request reports one screen or one match: more of the same event than this is noise. */
const MAX_PER_TYPE = 40;

interface ActiveLine {
  lineId: string;
  campaignId: string;
  placementId: string;
  kind: 'board' | 'card' | 'custom';
  market: string;
  units: number;
  brand: string;
  spec: CreativeSpec;
  imagePath: string | null;
  card: CampaignCard;
}

interface Snapshot {
  day: string;
  at: number;
  /** market → placement → lines in booking order. */
  byMarket: Map<string, Map<string, ActiveLine[]>>;
  /** `${lineId}:${market}` → line. */
  byLineMarket: Map<string, ActiveLine>;
}

let snapshot: Snapshot | undefined;
let loading: Promise<Snapshot> | undefined;

async function loadSnapshot(day: string): Promise<Snapshot> {
  const rows = await sql<Array<{
    line_id: string; campaign_id: string; placement_id: string; kind: ActiveLine['kind']; market: string; units: number;
    brand: string; spec: CreativeSpec | null; image_path: string | null; card: CampaignCard | null;
  }>>`
    SELECT b.line_id, b.campaign_id, b.placement_id, p.kind, b.market, b.units::int AS units,
           a.name AS brand, cr.spec, cr.image_path, c.card
      FROM ads.bookings b
      JOIN ads.campaigns c ON c.id = b.campaign_id
      JOIN ads.advertisers a ON a.id = c.advertiser_id
      JOIN ads.placements p ON p.id = b.placement_id
      JOIN ads.markets m ON m.code = b.market
      LEFT JOIN ads.creatives cr ON cr.id = c.creative_id
     WHERE c.status = 'running' AND a.status = 'active' AND p.enabled AND m.enabled
       AND b.week_start = ${weekStartOf(day)}::date
       AND c.starts_on <= ${day}::date AND c.ends_on >= ${day}::date
     ORDER BY c.submitted_at NULLS LAST, c.id, b.line_id`;
  const byMarket: Snapshot['byMarket'] = new Map();
  const byLineMarket: Snapshot['byLineMarket'] = new Map();
  for (const r of rows) {
    const line: ActiveLine = {
      lineId: r.line_id, campaignId: r.campaign_id, placementId: r.placement_id, kind: r.kind, market: r.market,
      units: r.units, brand: r.brand, spec: r.spec ?? {}, imagePath: r.image_path, card: r.card ?? {},
    };
    let placements = byMarket.get(r.market);
    if (!placements) byMarket.set(r.market, (placements = new Map()));
    const list = placements.get(r.placement_id) ?? [];
    list.push(line);
    placements.set(r.placement_id, list);
    byLineMarket.set(`${r.line_id}:${r.market}`, line);
  }
  return { day, at: Date.now(), byMarket, byLineMarket };
}

async function activeLines(now: Date): Promise<Snapshot> {
  const day = adsToday(now);
  if (snapshot && snapshot.day === day && Date.now() - snapshot.at < SNAPSHOT_MS) return snapshot;
  loading ??= loadSnapshot(day)
    .then((next) => (snapshot = next))
    .finally(() => { loading = undefined; });
  return loading;
}

export function clearServeCache(): void {
  snapshot = undefined;
}

/** The market a country belongs to: its own when it is on sale, else `row` (every other country), else none. */
export function marketFor(country: string | null | undefined, markets: Market[]): string | null {
  const iso = country?.trim().toUpperCase();
  const own = iso ? markets.find((m) => m.enabled && m.iso?.toUpperCase() === iso) : undefined;
  if (own) return own.code;
  return markets.find((m) => m.enabled && m.iso === null)?.code ?? null;
}

const slot = (l: ActiveLine) => ({
  lineId: l.lineId,
  campaignId: l.campaignId,
  brand: l.brand,
  text: l.spec.text ?? '',
  line: l.spec.line ?? '',
  bg: l.spec.bg ?? '#0B1F3A',
  fg: l.spec.fg ?? '#FFFFFF',
  imageUrl: creativeImageUrl(l.imagePath),
});
export type ServedSlot = ReturnType<typeof slot>;

const cardOf = (l: ActiveLine) => ({
  lineId: l.lineId,
  campaignId: l.campaignId,
  brand: l.brand,
  text: l.spec.text ?? '',
  bg: l.spec.bg ?? '#0B1F3A',
  fg: l.spec.fg ?? '#FFFFFF',
  imageUrl: creativeImageUrl(l.imagePath),
  headline: l.card.headline ?? '',
  line: l.card.line ?? '',
  code: l.card.code ?? '',
  url: l.card.url ?? '',
});
export type ServedCard = ReturnType<typeof cardOf>;

/** The board loop: each line takes as many slots as it booked, in booking order; unsold slots stay null. */
export function fillBoards(lines: Array<{ units: number }>, slots: number): Array<number | null> {
  const out: Array<number | null> = Array.from({ length: slots }, () => null);
  let at = 0;
  lines.forEach((line, index) => {
    for (let i = 0; i < line.units && at < slots; i += 1) out[at++] = index;
  });
  return out;
}

/** One of the sold shares at random, or null with the probability of the unsold share. */
export function pickShare<T>(lines: T[], capacity: number, random: () => number = Math.random): T | null {
  if (lines.length === 0 || capacity <= 0) return null;
  const index = Math.floor(random() * Math.max(capacity, lines.length));
  return lines[index] ?? null;
}

export interface Served {
  market: string | null;
  loop: { slots: number; seconds: number };
  boards: Array<ServedSlot | null>;
  queue: ServedCard | null;
  result: ServedCard | null;
  home: ServedCard | null;
  daily: ServedCard | null;
  tifo: ServedSlot | null;
}

async function serveMarket(country: string | null, now: Date, random: () => number): Promise<Served> {
  const card = await getRateCard();
  const market = marketFor(country, card.markets);
  const loop = { slots: card.settings.loop.slots, seconds: card.settings.loop.seconds };
  const empty = { market, loop, boards: Array.from({ length: loop.slots }, () => null as ServedSlot | null), queue: null, result: null, home: null, daily: null, tifo: null };
  if (!market) return empty;
  const placements = (await activeLines(now)).byMarket.get(market);
  if (!placements) return empty;
  const capacity = (id: string) => card.placements.find((p) => p.id === id)?.capacity ?? 0;
  const boardLines = placements.get('boards') ?? [];
  const pick = (id: string): ServedCard | null => {
    const line = pickShare(placements.get(id) ?? [], capacity(id), random);
    return line ? cardOf(line) : null;
  };
  const tifo = (placements.get('tifo') ?? [])[0];
  return {
    market,
    loop,
    boards: fillBoards(boardLines, loop.slots).map((i) => (i === null ? null : slot(boardLines[i]))),
    queue: pick('queue'),
    result: pick('result'),
    home: pick('home'),
    daily: pick('daily'),
    // Not in the first game build: present so a tifo that staff set up can be shown and counted later.
    tifo: tifo ? slot(tifo) : null,
  };
}

export const adsServe = {
  /**
   * What to show. The game asks this on its way into a match, so it must never be the reason a match fails:
   * if anything goes wrong here the answer is "nothing sold" and the game shows its own panels.
   */
  async serve(country: string | null, now: Date = new Date(), random: () => number = Math.random): Promise<Served> {
    try {
      return await serveMarket(country, now, random);
    } catch (error) {
      logger.warn({ err: error }, 'Ads serve failed; answering with nothing sold');
      return { market: null, loop: { slots: 8, seconds: 6 }, boards: Array.from({ length: 8 }, () => null), queue: null, result: null, home: null, daily: null, tifo: null };
    }
  },

  /**
   * Count what a game session saw. Never throws and never says what it ignored.
   * Returns the number of lines it counted something for (for tests and logs).
   */
  async recordEvents(body: EventsBody, country: string | null, now: Date = new Date()): Promise<number> {
    try {
      const card = await getRateCard();
      const market = marketFor(country, card.markets);
      if (!market) return 0;
      const active = await activeLines(now);
      const day = active.day;
      const game = /^[a-z0-9][a-z0-9_-]{0,31}$/.test(body.game.toLowerCase()) ? body.game.toLowerCase() : 'other';

      interface Tally { line: ActiveLine; impression: boolean; shows: number; seconds: number; clicks: number; codes: number }
      const tallies = new Map<string, Tally>();
      for (const event of body.events) {
        const line = active.byLineMarket.get(`${event.lineId.toLowerCase()}:${market}`);
        if (!line) continue;
        let t = tallies.get(line.lineId);
        if (!t) tallies.set(line.lineId, (t = { line, impression: false, shows: 0, seconds: 0, clicks: 0, codes: 0 }));
        if (event.type === 'impression') t.impression = true;
        else if (event.type === 'show') t.shows = Math.min(MAX_PER_TYPE, t.shows + 1);
        else if (event.type === 'click') t.clicks = Math.min(MAX_PER_TYPE, t.clicks + 1);
        else if (event.type === 'code') t.codes = Math.min(MAX_PER_TYPE, t.codes + 1);
        else if (event.type === 'time') {
          const value = Number.isFinite(event.value) ? Math.round(event.value as number) : 0;
          // Clamped per event, and per line for the whole request: one report covers one screen or one match.
          t.seconds = Math.min(MAX_SECONDS_PER_EVENT, t.seconds + Math.min(MAX_SECONDS_PER_EVENT, Math.max(0, value)));
        }
      }
      if (tallies.size === 0) return 0;
      const hash = viewerHash(body.viewer);

      await inTx(async (tx) => {
        // Sorted, so two requests touching the same rows always lock them in the same order.
        for (const t of [...tallies.values()].sort((a, b) => a.line.lineId.localeCompare(b.line.lineId))) {
          let impressions = 0;
          if (t.impression) {
            const fresh = await tx`
              INSERT INTO ads.impression_keys (line_id, session_key, day) VALUES (${t.line.lineId}, ${body.session}, ${day}::date)
              ON CONFLICT DO NOTHING RETURNING 1`;
            impressions = fresh.length;
            if (impressions > 0 && hash) {
              await tx`
                INSERT INTO ads.viewers (campaign_id, viewer_hash, first_day) VALUES (${t.line.campaignId}, ${hash}, ${day}::date)
                ON CONFLICT DO NOTHING`;
            }
          }
          if (impressions + t.shows + t.seconds + t.clicks + t.codes === 0) continue;
          await tx`
            INSERT INTO ads.delivery AS d (campaign_id, line_id, placement_id, market, day, game, device,
                                           impressions, shows, seconds_in_view, clicks, code_copies)
            VALUES (${t.line.campaignId}, ${t.line.lineId}, ${t.line.placementId}, ${market}, ${day}::date, ${game}, ${body.device},
                    ${impressions}, ${t.shows}, ${t.seconds}, ${t.clicks}, ${t.codes})
            ON CONFLICT (line_id, market, day, game, device) DO UPDATE SET
              impressions = d.impressions + EXCLUDED.impressions,
              shows = d.shows + EXCLUDED.shows,
              seconds_in_view = d.seconds_in_view + EXCLUDED.seconds_in_view,
              clicks = d.clicks + EXCLUDED.clicks,
              code_copies = d.code_copies + EXCLUDED.code_copies`;
        }
      });
      return tallies.size;
    } catch (error) {
      logger.warn({ err: error }, 'Ads events could not be recorded');
      return 0;
    }
  },
};
