/**
 * What the game shows and what it reports back.
 *
 * `serve` answers from memory: one snapshot of every cell running today (all markets) with what it has delivered so
 * far, re-read at most once a minute, plus a signed token the game must send back with its reports. Each request draws
 * which cells it shows: a cell is shown as often as it needs to be to spend its budget evenly up to its last day
 * (pacing), and never once its budget is spent.
 *
 * `recordEvents` is public and unauthenticated, so it trusts nothing:
 *   - a report counts only with a token `serve` signed in the last six hours, and only for lines running today in the
 *     token's market, of a campaign that has not been closed (its money is settled then);
 *   - a viewable impression counts once per line per game session, and one address or one token can only start so
 *     many sessions a day;
 *   - shows, seconds and taps count only for a session that has its impression, up to what one real session can hold;
 *   - the game name is one of a fixed list, so nobody can grow the delivery table;
 *   - it is ONE statement (no transaction held open across round trips) and only a few run at once: when the database
 *     is busy a report is dropped, because reporting must never crowd out gameplay.
 * It never reports an error back.
 */
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { addressHash, readServeToken, signServeToken, viewerHash } from './ads.config.js';
import { boughtImpressions, weeklyImpressions } from './ads.pricing.js';
import { getRateCard } from './ads.rate-card.js';
import type { EventsBody } from './ads.schemas.js';
import { creativeImageUrl } from './ads.storage.js';
import type { CampaignCard, CreativeSpec, Market, PacingSettings, RateCard } from './ads.types.js';
import { adsToday, endOfDay } from './ads.weeks.js';

const SNAPSHOT_MS = 60_000;
/** One request reports one screen or one match: more of the same event than this is noise. */
const MAX_PER_TYPE = 40;
const MAX_SECONDS_PER_EVENT = 600;

/** The names the game sends. Anything else is filed under `other`, one bucket, so the name cannot be used to grow the table. */
export const KNOWN_GAMES: ReadonlySet<string> = new Set(['kickoff', 'stage', 'tic-tac-toe', 'sky-shot', 'search', 'full-time', 'play']);

/**
 * Caps that stop one client from minting delivery. They are deliberately loose for honest traffic and tight for a script.
 *   - impressions per address per line per day: whole towns share one mobile address (carrier NAT) and an office or a
 *     school plays from one, so this is hundreds, not tens. A script on one address still cannot add more than this to
 *     a line in a day, which is a few percent of a week's traffic in the smallest market.
 *   - sessions per token per line: a token is one page load; even a long sitting is a few dozen matches.
 *   - per session: a match shows a board slot every 48 seconds and lasts minutes; a card is tapped once or twice.
 */
export const CAPS = {
  impressionsPerAddressPerLinePerDay: 300,
  sessionsPerTokenPerLine: 40,
  showsPerSession: 300,
  secondsPerSession: 3600,
  clicksPerSession: 5,
  codesPerSession: 5,
} as const;
/** No delivery row is ever pushed near the integer limit, whatever is sent. */
const MAX_ROW = 1_000_000_000;

/**
 * Reports being written at once on this replica. The pool has about a dozen connections and gameplay needs them: a
 * report that arrives while this many are in flight is dropped (the caller still gets its 204).
 */
export const MAX_EVENTS_IN_FLIGHT = 3;
let eventsInFlight = 0;
let eventsDropped = 0;

interface ActiveLine {
  lineId: string;
  campaignId: string;
  placementId: string;
  kind: 'board' | 'card' | 'custom';
  market: string;
  /** Impressions the cell's budget pays for at its locked CPM. */
  bought: number;
  /** Viewable impressions counted when the snapshot was read. */
  delivered: number;
  /** The last day of the flight. */
  endsOn: string;
  brand: string;
  spec: CreativeSpec;
  imagePath: string | null;
  card: CampaignCard;
}

interface Snapshot {
  day: string;
  at: number;
  /** market → placement → cells, oldest order first. */
  byMarket: Map<string, Map<string, ActiveLine[]>>;
  /** `${lineId}:${market}` → line. */
  byLineMarket: Map<string, ActiveLine>;
}

let snapshot: Snapshot | undefined;
let loading: Promise<Snapshot> | undefined;

async function loadSnapshot(day: string): Promise<Snapshot> {
  const rows = await sql<Array<{
    line_id: string; campaign_id: string; placement_id: string; kind: ActiveLine['kind']; market: string;
    cpm_cents: number; budget_cents: number; delivered: number; ends_on: string;
    brand: string; spec: CreativeSpec | null; image_path: string | null; card: CampaignCard | null;
  }>>`
    SELECT b.line_id, b.campaign_id, b.placement_id, p.kind, b.market, b.cpm_cents, b.price_cents AS budget_cents,
           coalesce(dv.delivered, 0)::float8 AS delivered, c.ends_on::text AS ends_on,
           coalesce(c.brand, a.name) AS brand, cr.spec, cr.image_path, c.card
      FROM ads.bookings b
      JOIN ads.campaigns c ON c.id = b.campaign_id
      JOIN ads.advertisers a ON a.id = c.advertiser_id
      JOIN ads.placements p ON p.id = b.placement_id
      JOIN ads.markets m ON m.code = b.market
      LEFT JOIN ads.creatives cr ON cr.id = c.creative_id
      LEFT JOIN (
        SELECT d.line_id, d.market, sum(d.impressions) AS delivered
          FROM ads.delivery d JOIN ads.campaigns rc ON rc.id = d.campaign_id AND rc.status = 'running'
         GROUP BY d.line_id, d.market
      ) dv ON dv.line_id = b.line_id AND dv.market = b.market
     WHERE c.status = 'running' AND a.status = 'active' AND p.enabled AND m.enabled
       AND c.starts_on <= ${day}::date AND c.ends_on >= ${day}::date
     ORDER BY c.submitted_at NULLS LAST, c.id, b.line_id`;
  const byMarket: Snapshot['byMarket'] = new Map();
  const byLineMarket: Snapshot['byLineMarket'] = new Map();
  for (const r of rows) {
    const line: ActiveLine = {
      lineId: r.line_id, campaignId: r.campaign_id, placementId: r.placement_id, kind: r.kind, market: r.market,
      bought: boughtImpressions(r.budget_cents, r.cpm_cents), delivered: r.delivered, endsOn: r.ends_on,
      brand: r.brand, spec: r.spec ?? {}, imagePath: r.image_path, card: r.card ?? {},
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

const DAY_MS = 86_400_000;

/**
 * How likely a cell is to be in one answer, 0 when its budget is spent.
 *
 * It still has `remaining` impressions to deliver and `daysLeft` to do it in, so it needs `remaining / daysLeft` a day;
 * the placement has `supply` viewable impressions a day in this market. Showing it in that share of the answers (a
 * little more, `headroom`, because not every answer becomes a counted impression) spends the budget evenly up to the
 * last day. A cell that is ahead of its plan gets a low chance, never below `minChance`; one that is behind gets 1.
 */
export function cellChance(
  cell: { bought: number; delivered: number; endsOn: string },
  supplyPerDay: number,
  pacing: PacingSettings,
  now: Date,
): number {
  const remaining = cell.bought - cell.delivered;
  if (!(remaining > 0)) return 0;
  if (!(supplyPerDay > 0)) return 1;
  const daysLeft = Math.max(1 / 24, (endOfDay(cell.endsOn) - now.getTime()) / DAY_MS);
  const chance = (remaining / daysLeft / supplyPerDay) * pacing.headroom;
  return Math.min(1, Math.max(pacing.minChance, chance));
}

/** Draw up to `count` items without replacement, each draw weighted by `weight`. Keeps the draw order. */
export function drawWeighted<T>(items: T[], weight: (item: T) => number, count: number, random: () => number = Math.random): T[] {
  const pool = items.filter((item) => weight(item) > 0);
  const out: T[] = [];
  while (out.length < count && pool.length > 0) {
    const total = pool.reduce((sum, item) => sum + weight(item), 0);
    let at = random() * total;
    let index = pool.length - 1;
    for (let i = 0; i < pool.length; i += 1) {
      at -= weight(pool[i]);
      if (at < 0) { index = i; break; }
    }
    out.push(...pool.splice(index, 1));
  }
  return out;
}

/**
 * The board loop for `sponsors` sponsors: which sponsor (by index) each slot shows, null for the game's own panels.
 * Sponsors never take more than `sponsorSlots` of the loop; they share those slots evenly, in turn, and the house
 * slots are spread through the loop, never side by side while there is room. No sponsor: every slot is the game's.
 */
export function layoutBoards(sponsors: number, slots: number, sponsorSlots: number): Array<number | null> {
  const size = Math.max(0, Math.floor(slots));
  const out: Array<number | null> = Array.from({ length: size }, () => null);
  const sold = sponsors > 0 ? Math.max(0, Math.min(size, Math.floor(sponsorSlots))) : 0;
  const house = size - sold;
  let turn = 0;
  for (let i = 0; i < size; i += 1) {
    // Slot i is a house slot when the running count of house slots steps up here: evenly spaced, the last one last.
    const isHouse = Math.floor(((i + 1) * house) / size) > Math.floor((i * house) / size);
    if (!isHouse && sold > 0) out[i] = turn++ % sponsors;
  }
  return out;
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
  /** Send this back as `token` in POST /events. Empty when nothing can be reported. */
  token: string;
}

/** The cells of one placement that are in this answer, each with its chance: one draw per cell. */
function cellsIn(cells: ActiveLine[], card: RateCard, market: string, now: Date, random: () => number): Array<{ line: ActiveLine; chance: number }> {
  if (cells.length === 0) return [];
  const placement = card.placements.find((p) => p.id === cells[0].placementId);
  const supply = placement ? (weeklyImpressions(placement, market, card.inventory) / 7) * card.settings.estimate.inViewRate : 0;
  const out: Array<{ line: ActiveLine; chance: number }> = [];
  for (const line of cells) {
    const chance = cellChance(line, supply, card.settings.pacing, now);
    if (chance > 0 && random() < chance) out.push({ line, chance });
  }
  return out;
}

let warnedNoKey = false;

async function serveMarket(country: string | null, now: Date, random: () => number): Promise<Served> {
  const card = await getRateCard();
  const market = marketFor(country, card.markets);
  const loop = { slots: card.settings.loop.slots, seconds: card.settings.loop.seconds };
  const token = market ? signServeToken(market, now) : '';
  const empty = { market, loop, boards: Array.from({ length: loop.slots }, () => null as ServedSlot | null), queue: null, result: null, home: null, daily: null, tifo: null, token };
  if (!market) return empty;
  // Without a signing key nothing shown could be reported, so nobody would pay for it: then nothing paid is shown.
  if (!token) {
    if (!warnedNoKey) logger.error('Ads: no signing key (ADS_VIEWER_SALT or SUPABASE_JWT_SECRET), so no campaign is served');
    warnedNoKey = true;
    return empty;
  }
  const placements = (await activeLines(now)).byMarket.get(market);
  if (!placements) return empty;
  const inAnswer = (id: string) => cellsIn(placements.get(id) ?? [], card, market, now, random);
  const one = (id: string): ActiveLine | null => drawWeighted(inAnswer(id), (c) => c.chance, 1, random)[0]?.line ?? null;
  const pick = (id: string): ServedCard | null => {
    const line = one(id);
    return line ? cardOf(line) : null;
  };
  const sponsorSlots = Math.min(loop.slots, card.settings.loop.sponsorSlots);
  const sponsors = drawWeighted(inAnswer('boards'), (c) => c.chance, sponsorSlots, random).map((c) => slot(c.line));
  const tifo = one('tifo');
  return {
    market,
    loop,
    boards: layoutBoards(sponsors.length, loop.slots, sponsorSlots).map((i) => (i === null ? null : sponsors[i])),
    queue: pick('queue'),
    result: pick('result'),
    home: pick('home'),
    daily: pick('daily'),
    // Not in the first game build: present so a tifo that staff set up can be shown and counted later.
    tifo: tifo ? slot(tifo) : null,
    token,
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
      return { market: null, loop: { slots: 8, seconds: 6 }, boards: Array.from({ length: 8 }, () => null), queue: null, result: null, home: null, daily: null, tifo: null, token: '' };
    }
  },

  /**
   * Count what a game session saw. Never throws and never says what it ignored.
   * Returns the number of lines it counted something for (for tests and logs).
   */
  async recordEvents(body: EventsBody, address: string | null, now: Date = new Date()): Promise<number> {
    try {
      const token = readServeToken(body.token, now);
      if (!token) return 0;
      const market = token.market;
      const active = await activeLines(now);
      const day = active.day;
      const game = KNOWN_GAMES.has(body.game.toLowerCase()) ? body.game.toLowerCase() : 'other';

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

      if (eventsInFlight >= MAX_EVENTS_IN_FLIGHT) {
        eventsDropped += 1;
        if (eventsDropped % 100 === 1) logger.warn({ dropped: eventsDropped }, 'Ads events dropped: the database is busy');
        return 0;
      }
      // Sorted, so two reports touching the same rows always lock them in the same order.
      const rows = [...tallies.values()].sort((a, b) => a.line.lineId.localeCompare(b.line.lineId));
      const ipHash = addressHash(address ?? 'unknown', day);
      const person = viewerHash(body.viewer) ?? '';
      eventsInFlight += 1;
      try {
        const counted = await sql<Array<{ line_id: string }>>`
          WITH reported AS (
            SELECT * FROM unnest(
              ${rows.map((r) => r.line.lineId)}::uuid[], ${rows.map((r) => r.line.campaignId)}::uuid[], ${rows.map((r) => r.line.placementId)}::text[],
              ${rows.map((r) => (r.impression ? 1 : 0))}::int[], ${rows.map((r) => r.shows)}::int[], ${rows.map((r) => r.seconds)}::int[],
              ${rows.map((r) => r.clicks)}::int[], ${rows.map((r) => r.codes)}::int[]
            ) AS t(line_id, campaign_id, placement_id, imp, shows, seconds, clicks, codes)
          ),
          -- Closing a campaign locks its row, adds up what was delivered and returns the rest of the money. This lock
          -- makes a report either finish before that sum or, having waited, find the campaign closed and count nothing:
          -- the snapshot that let the report in can be a minute old. It does not get in the way of anything else that
          -- updates campaigns, and reports lock in one order.
          open AS MATERIALIZED (
            SELECT c.id FROM ads.campaigns c
             WHERE c.id IN (SELECT campaign_id FROM reported) AND c.status IN ('running', 'paused') AND c.settled_at IS NULL
             ORDER BY c.id FOR KEY SHARE
          ),
          input AS MATERIALIZED (
            SELECT r.* FROM reported r JOIN open o ON o.id = r.campaign_id
          ),
          -- A session's first impression of a line: refused once this address or this token has started its share.
          -- The row keeps the running totals the session has reported (uncapped); what counts is capped below.
          fresh AS (
            INSERT INTO ads.impression_keys (line_id, session_key, day, ip_hash, token_id, shows, seconds, clicks, codes)
            SELECT i.line_id, ${body.session}, ${day}::date, ${ipHash}, ${token.id}, i.shows, i.seconds, i.clicks, i.codes
              FROM input i
             WHERE i.imp = 1
               AND (SELECT count(*) FROM ads.impression_keys k
                     WHERE k.line_id = i.line_id AND k.day = ${day}::date AND k.ip_hash = ${ipHash}) < ${CAPS.impressionsPerAddressPerLinePerDay}
               AND (SELECT count(*) FROM ads.impression_keys k
                     WHERE k.token_id = ${token.id} AND k.line_id = i.line_id) < ${CAPS.sessionsPerTokenPerLine}
            ON CONFLICT (line_id, session_key) DO NOTHING
            RETURNING line_id, least(${CAPS.showsPerSession}, shows) AS shows, least(${CAPS.secondsPerSession}, seconds) AS seconds,
                      least(${CAPS.clicksPerSession}, clicks) AS clicks, least(${CAPS.codesPerSession}, codes) AS codes
          ),
          -- A session that already has its impression: more shows, seconds and taps, up to what one session can hold.
          -- What is counted is worked out from the row as written (its total before this report = new total − this
          -- report), so two reports of one session arriving together can never count the same room twice.
          known AS (
            UPDATE ads.impression_keys k SET
                   shows = least(${MAX_ROW}, k.shows + i.shows), seconds = least(${MAX_ROW}, k.seconds + i.seconds),
                   clicks = least(${MAX_ROW}, k.clicks + i.clicks), codes = least(${MAX_ROW}, k.codes + i.codes)
              FROM input i
             WHERE k.line_id = i.line_id AND k.session_key = ${body.session}
               AND i.shows + i.seconds + i.clicks + i.codes > 0
            RETURNING k.line_id,
                      greatest(0, least(i.shows, ${CAPS.showsPerSession} - (k.shows - i.shows))) AS shows,
                      greatest(0, least(i.seconds, ${CAPS.secondsPerSession} - (k.seconds - i.seconds))) AS seconds,
                      greatest(0, least(i.clicks, ${CAPS.clicksPerSession} - (k.clicks - i.clicks))) AS clicks,
                      greatest(0, least(i.codes, ${CAPS.codesPerSession} - (k.codes - i.codes))) AS codes
          ),
          people AS (
            INSERT INTO ads.viewers (campaign_id, viewer_hash, first_day)
            SELECT DISTINCT i.campaign_id, ${person}, ${day}::date
              FROM fresh f JOIN input i USING (line_id)
             WHERE ${person} <> ''
            ON CONFLICT DO NOTHING
          ),
          delta AS (
            SELECT i.line_id, i.campaign_id, i.placement_id, 1 AS impressions, f.shows, f.seconds, f.clicks, f.codes
              FROM fresh f JOIN input i USING (line_id)
            UNION ALL
            SELECT i.line_id, i.campaign_id, i.placement_id, 0, k.shows, k.seconds, k.clicks, k.codes
              FROM known k JOIN input i USING (line_id)
          )
          INSERT INTO ads.delivery AS d (campaign_id, line_id, placement_id, market, day, game, device,
                                         impressions, shows, seconds_in_view, clicks, code_copies)
          SELECT campaign_id, line_id, placement_id, ${market}, ${day}::date, ${game}, ${body.device},
                 impressions, shows, seconds, clicks, codes
            FROM delta
           WHERE impressions + shows + seconds + clicks + codes > 0
           ORDER BY line_id
          ON CONFLICT (line_id, market, day, game, device) DO UPDATE SET
            impressions = least(${MAX_ROW}, d.impressions + EXCLUDED.impressions),
            shows = least(${MAX_ROW}, d.shows + EXCLUDED.shows),
            seconds_in_view = least(${MAX_ROW}, d.seconds_in_view + EXCLUDED.seconds_in_view),
            clicks = least(${MAX_ROW}, d.clicks + EXCLUDED.clicks),
            code_copies = least(${MAX_ROW}, d.code_copies + EXCLUDED.code_copies)
          RETURNING d.line_id`;
        return counted.length;
      } finally {
        eventsInFlight -= 1;
      }
    } catch (error) {
      logger.warn({ err: error }, 'Ads events could not be recorded');
      return 0;
    }
  },
};
