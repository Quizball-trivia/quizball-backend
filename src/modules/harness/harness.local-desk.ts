import { AuthorizationError, ConflictError, NotFoundError, ValidationError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { sql, withStatementTimeout } from '../../db/index.js';
import { HOME_GAMES, type Point } from './harness.home-checks.rules.js';
import { TITLE } from './harness.marks.js';
import {
  COUNTRY_META,
  GAME_META,
  MAX_ITEMS_PER_GAME_COUNTRY_NIGHT,
  MAX_ITEMS_PER_NIGHT,
  ORDERABLE_GAMES,
  checkNightlyOrderCap,
  contentMarkGame,
  contentMarkShelf,
  localDeskIdeaPlanSchema,
  mapReviewToMark,
  reportTargetForGame,
  type LocalDeskCreateIdeaBody,
  type LocalDeskCreateOrderBody,
  type LocalDeskGame,
  type LocalDeskGameOrDay,
  type LocalDeskIdeaPlan,
  type LocalDeskNeed,
  type LocalDeskReadQuery,
  type LocalDeskReviewBody,
  type OrderableGame,
  type PlayerPreviewText,
} from './harness.local-desk.pure.js';

// HQ -> Local content (Tato's desk):
// - Decisions 1-3: Zero changes to shared sign-in; authorization runs ONLY on local-desk.routes.ts via fresh PK lookup.
// - Decision 4 (<= 10 ms): Computes NOTHING on read. Reads pre-built harness.local_desk_cards (page of 20)
//   and harness.local_desk_summaries (1 row per market+game) populated by scripts/local-desk-load.ts.
//   Each press mutates only its own rows & summary counters in O(1).
// - Decision 5: "This fact is wrong" logs into harness.local_desk_fact_flags. It writes public.game_reports
//   ONLY when harness.policies key `local_desk.report_live` is true (starts OFF).
// - Decision 6: Page size 20; server returns exact counts on read, review, and undo (browser never adds).
// - Decision 7: Undo verifies exact applied_mark_at / applied_check_at / applied_out_at; if any row changed
//   since, refuses with 409 "Changed since, not undone."

type Db = typeof sql;
const READ_MS = 10_000;
export const REVIEW_PAGE_SIZE = 20;
const DEFAULT_FLOOR = 30;
const DEFAULT_ALARM = 10;
const HARD_EVERY = 3;
const ORDER_LOCK = 'local-desk-orders';
const COUNTRY_ORDER = ['ge', 'tr', 'es', 'it', 'uk', 'fr', 'de', 'br'] as const;

export interface LocalDeskActor {
  id: string;
  name: string;
  isAdmin: boolean;
}

export type IdeaPlanner = (input: {
  prompt: string;
  country?: string;
  seatId: string;
}) => Promise<LocalDeskIdeaPlan>;

let registeredIdeaPlanner: IdeaPlanner | null = null;
export function setLocalDeskIdeaPlanner(planner: IdeaPlanner | null): void {
  registeredIdeaPlanner = planner;
}

function assertActor(actor: LocalDeskActor | null | undefined): LocalDeskActor {
  if (!actor || !actor.id) {
    throw new AuthorizationError('Authentication required.');
  }
  return { id: actor.id, name: actor.name.trim() || actor.id, isAdmin: actor.isAdmin };
}

/** Current Georgia calendar day (UTC+4) for nightly order caps and "reviewed today" counter. */
function georgiaDay(now = new Date()): string {
  return new Date(now.getTime() + 4 * 3_600_000).toISOString().slice(0, 10);
}

interface PolicyRow { key: string; value: unknown }
interface SeatAccountRow {
  id: string;
  label: string;
  status: string;
  soft_pct: number;
  state: string;
  windows: Record<string, { utilization?: number; resets_at?: string; status?: string }> | null;
}

async function assertEnabled(db: Db = sql): Promise<void> {
  const [row] = await db<Array<{ value: unknown }>>`
    SELECT value FROM harness.policies WHERE key = 'local_desk.on'`;
  if (row?.value !== true) throw new NotFoundError('Local desk is switched off.');
}

/** Orders and own ideas are taken only when somebody has switched them on: until then nothing would build them. */
async function ordersOn(db: Db = sql): Promise<boolean> {
  const [row] = await db<Array<{ value: unknown }>>`
    SELECT value FROM harness.policies WHERE key = 'local_desk.orders_on'`;
  return row?.value === true;
}
async function assertOrdersOn(): Promise<void> {
  if (!(await ordersOn())) throw new ConflictError('Orders and own ideas are not open yet.');
}

function relativeTime(date: Date, now: number): { en: string; ka: string } {
  const mins = Math.max(1, Math.round((now - date.getTime()) / 60_000));
  if (mins < 60) return { en: `${mins} min ago`, ka: `${mins} წთ წინ` };
  const hours = Math.round(mins / 60);
  if (hours < 24) return { en: `${hours} h ago`, ka: `${hours} სთ წინ` };
  const days = Math.round(hours / 24);
  return { en: `${days} d ago`, ka: `${days} დღის წინ` };
}

function formatReset(iso: string | undefined): { en: string | null; ka: string | null } {
  if (!iso) return { en: null, ka: null };
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return { en: null, ka: null };
  const fmt = new Intl.DateTimeFormat('en-GB', {
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'Asia/Tbilisi',
  }).format(new Date(ts));
  return { en: `${fmt} (Georgia time)`, ka: `${fmt} (თბილისის დროით)` };
}

async function loadAgent(policies: ReadonlyMap<string, unknown>) {
  const seatId = typeof policies.get('local_desk.agent_seat') === 'string'
    ? (policies.get('local_desk.agent_seat') as string)
    : null;

  if (!seatId) {
    return {
      name: "Tato's Scout",
      seatConnected: false,
      seatLabel: 'Your agent has no AI account yet',
      seatLabelKa: 'შენს აგენტს AI ანგარიში ჯერ არ აქვს',
      isOn: false,
      status: 'unconnected' as const,
      weeklyUsed: null,
      weeklyLimit: null,
      resetsAt: null,
      resetsAtKa: null,
    };
  }

  const [seat] = await sql<SeatAccountRow[]>`
    SELECT id, label, status, soft_pct, state, windows
      FROM harness.accounts WHERE id = ${seatId}`;

  if (!seat) {
    return {
      name: "Tato's Scout",
      seatConnected: false,
      seatLabel: 'Your agent has no AI account yet',
      seatLabelKa: 'შენს აგენტს AI ანგარიში ჯერ არ აქვს',
      isOn: false,
      status: 'unconnected' as const,
      weeklyUsed: null,
      weeklyLimit: null,
      resetsAt: null,
      resetsAtKa: null,
    };
  }

  const sevenDay = seat.windows?.seven_day;
  // Unknown utilization stays null (displayed as "not known", NEVER invented 0%)
  const used = typeof sevenDay?.utilization === 'number' && Number.isFinite(sevenDay.utilization)
    ? Math.round(sevenDay.utilization * 100)
    : null;
  const reset = formatReset(sevenDay?.resets_at);
  const full = seat.state === 'limit' || (used !== null && used >= seat.soft_pct);
  const active = seat.status === 'active';

  return {
    name: "Tato's Scout",
    seatConnected: true,
    seatLabel: seat.label,
    seatLabelKa: seat.label,
    isOn: active,
    status: !active ? ('paused' as const) : full ? ('empty' as const) : ('idle' as const),
    weeklyUsed: used,
    weeklyLimit: seat.soft_pct,
    resetsAt: reset.en,
    resetsAtKa: reset.ka,
  };
}

interface StoredCardRow {
  challenge_type: LocalDeskGame;
  market: string;
  question_id: string;
  difficulty: 'easy' | 'medium' | 'hard';
  all_passed: boolean;
  has_failed: boolean;
  blocked_reason: string | null;
  blocked_reason_ka: string | null;
  preview_en: PlayerPreviewText;
  preview_ka: PlayerPreviewText;
  proof: { quote: string; sourceTitle: string; sourceUrl: string };
  checks: Array<{ key: Point; state: 'passed' | 'open' | 'failed'; detail: string }>;
  live_for_all: boolean;
  out_at: Date | null;
  created_at: Date;
}

interface StoredSummaryRow {
  market: string;
  game: LocalDeskGameOrDay;
  places: number;
  items_total: number;
  items_ready: number;
  items_open: number;
  items_failed: number;
  items_soft: number;
  items_hard: number;
  days_consecutive: number;
  days_stored: number;
  owner_live: boolean;
}

/**
 * Decision 6D: Shortages are NEVER stored; always computed from the inventory counters
 * in the one summary row (`missing = max(0, wanted - there)`), so every review and undo
 * updates shortages automatically without drift.
 */
function shortageFromSummary(s: StoredSummaryRow, floor: number): { wanted: number; there: number; missing: number } {
  if (s.game === 'ticTacToe') {
    const wanted = floor;
    const there = Math.min(floor, s.days_consecutive);
    return { wanted, there, missing: Math.max(0, wanted - there) };
  }
  const wanted = floor * s.places;
  const hardCap = Math.floor(floor / HARD_EVERY) * s.places;
  const hardUsed = Math.min(s.items_hard, hardCap);
  const there = s.items_soft + hardUsed;
  return { wanted, there, missing: Math.max(0, wanted - there) };
}

interface StoredOrderRow {
  id: string;
  name: string;
  game: OrderableGame;
  market: string;
  wanted: number;
  difficulty: string;
  topic: string;
  state: 'queued' | 'running' | 'done' | 'cancelled';
  night_day: string;
  editor_name: string;
  created_at: Date;
}

function buildNeedsFromSummaries(summaries: readonly StoredSummaryRow[], floor: number): LocalDeskNeed[] {
  const candidates = summaries
    .map((s) => ({ s, ...shortageFromSummary(s, floor) }))
    .filter((x) => x.missing > 0)
    .map(({ s, wanted, there, missing }) => {
      const cMeta = COUNTRY_META[s.market] ?? {
        name: s.market.toUpperCase(),
        nameKa: s.market.toUpperCase(),
        flag: '🏳️',
        firstWave: false,
      };
      const gMeta = GAME_META[s.game];
      const have = there;
      const target = wanted;
      const why = s.game === 'ticTacToe'
        ? `${cMeta.name} has ${s.days_consecutive} consecutive days from tomorrow (${s.days_stored} stored) — ${missing} needed for ${floor} days.`
        : `${cMeta.name} has ${have} ${have === 1 ? gMeta.unit.replace(/s$/, '') : gMeta.unit} in ${gMeta.name}, ${target} are needed for ${floor} days.`;
      const whyKa = s.game === 'ticTacToe'
        ? `${cMeta.nameKa}-ს ხვალიდან ${s.days_consecutive} უწყვეტი დღე აქვს (${s.days_stored} აწყობილი) — საჭიროა ${missing}.`
        : `${cMeta.nameKa}-ს ${have} ${gMeta.unitKa} აქვს (${gMeta.nameKa}), ${floor} დღისთვის საჭიროა ${target}.`;
      return { s, cMeta, gMeta, have, target, missing, why, whyKa };
    })
    .sort((a, b) => {
      const zeroDiff = Number(b.have === 0) - Number(a.have === 0);
      if (zeroDiff !== 0) return zeroDiff;
      const waveDiff = Number(b.cMeta.firstWave) - Number(a.cMeta.firstWave);
      if (waveDiff !== 0) return waveDiff;
      const haveDiff = a.have - b.have;
      if (haveDiff !== 0) return haveDiff;
      const ordA = COUNTRY_ORDER.indexOf(a.s.market as (typeof COUNTRY_ORDER)[number]);
      const ordB = COUNTRY_ORDER.indexOf(b.s.market as (typeof COUNTRY_ORDER)[number]);
      return (ordA === -1 ? 99 : ordA) - (ordB === -1 ? 99 : ordB) || a.s.game.localeCompare(b.s.game);
    });

  return candidates.map(({ s, cMeta, gMeta, have, target, missing, why, whyKa }, idx) => ({
    id: `need-${s.market}-${s.game}`,
    country: s.market,
    game: s.game,
    gameName: gMeta.name,
    gameNameKa: gMeta.nameKa,
    count: missing,
    orderBatchMax: Math.min(missing, MAX_ITEMS_PER_GAME_COUNTRY_NIGHT),
    unit: gMeta.unit,
    unitKa: gMeta.unitKa,
    have,
    target,
    places: s.places,
    level: 'Easy & medium',
    levelKa: 'მარტივი და საშუალო',
    why,
    whyKa,
    where: gMeta.whereEn(cMeta.name),
    whereKa: gMeta.whereKa(cMeta.nameKa),
    readyTime: gMeta.readyTime,
    readyTimeKa: gMeta.readyTimeKa,
    makerAvailable: gMeta.makerAvailable,
    makerNote: gMeta.makerNote,
    makerNoteKa: gMeta.makerNoteKa,
    ownerLive: s.owner_live,
    priority: idx + 1,
  }));
}

function buildMadeBatchesFromSummaries(summaries: readonly StoredSummaryRow[]) {
  return summaries
    .filter((s) => s.items_total > 0 || s.days_stored > 0)
    .map((s) => {
      const gMeta = GAME_META[s.game];
      const cMeta = COUNTRY_META[s.market];
      const nameEn = cMeta?.name ?? s.market.toUpperCase();
      const nameKa = cMeta?.nameKa ?? nameEn;
      const isWholeDay = s.game === 'ticTacToe';
      const status = s.owner_live ? ('live' as const) : isWholeDay ? ('ready_off' as const) : ('waiting_checks' as const);

      const daysLabel = s.owner_live
        ? `${s.days_consecutive} days live`
        : isWholeDay
          ? `${s.days_stored} days built (${s.days_consecutive} from tomorrow) · switched off (0 live)`
          : `${s.items_ready} ready · ${s.items_open} open questions${s.items_failed > 0 ? ` · ${s.items_failed} failed` : ''}`;
      const daysLabelKa = s.owner_live
        ? `${s.days_consecutive} დღე ლაივში`
        : isWholeDay
          ? `${s.days_stored} დღე აწყობილია (ხვალიდან ${s.days_consecutive}) · გამორთულია`
          : `${s.items_ready} მზადაა · ${s.items_open} ღია კითხვა${s.items_failed > 0 ? ` · ${s.items_failed} ჩავარდა` : ''}`;

      return {
        id: `batch-${s.market}-${s.game}`,
        country: s.market,
        game: s.game,
        gameName: gMeta.name,
        gameNameKa: gMeta.nameKa,
        title: `${nameEn} · ${gMeta.name}`,
        titleKa: `${nameKa} · ${gMeta.nameKa}`,
        status,
        ownerLive: s.owner_live,
        waitingChecks: s.items_open,
        builtOff: !s.owner_live && isWholeDay ? s.days_stored : 0,
        live: s.owner_live ? s.days_consecutive : 0,
        daysLabel,
        daysLabelKa,
      };
    })
    .sort((a, b) => {
      const ordA = COUNTRY_ORDER.indexOf(a.country as (typeof COUNTRY_ORDER)[number]);
      const ordB = COUNTRY_ORDER.indexOf(b.country as (typeof COUNTRY_ORDER)[number]);
      return (ordA === -1 ? 99 : ordA) - (ordB === -1 ? 99 : ordB) || a.game.localeCompare(b.game);
    });
}

function buildReviewCountsMap(
  knownMarkets: Iterable<string>,
  countRows: ReadonlyArray<{ market: string; n: number }>,
): Record<string, number> {
  // Decision 6B: always include EVERY country, also with 0, so the client never falls back to a stale badge.
  const reviewCountsByCountry: Record<string, number> = {};
  for (const c of COUNTRY_ORDER) reviewCountsByCountry[c] = 0;
  for (const m of knownMarkets) reviewCountsByCountry[m] = 0;
  for (const r of countRows) reviewCountsByCountry[r.market] = r.n;
  return reviewCountsByCountry;
}

interface StoredMarkPreImage {
  game: string;
  shelf: string;
  item_id: string;
  mark: string;
  reasons: string[];
  note: string;
  title: string;
  lines: unknown;
  tags: string[];
  made_by: string;
  member: string;
  member_id: string;
  marked_at: string;
  settled_by: string | null;
  settled_at: string | null;
}

interface StoredHomeItemPreImage {
  market: string;
  difficulty: 'easy' | 'medium' | 'hard';
  ready_at: string | null;
  all_passed: boolean;
  has_failed: boolean;
}

interface StoredCheckPreImage {
  challenge_type: string;
  question_id: string;
  point: string;
  market: string;
  passed: boolean;
  checked_by: string;
  guess: boolean;
  note: string | null;
  url: string | null;
  seen: string;
  checked_at: string;
}

export const localDesk = {
  /**
   * Decision 4 (<= 10 ms): reads ONLY prepared tables (`harness.local_desk_cards` page of 20
   * + `harness.local_desk_summaries` + policies + orders). Zero heavy computation on the game server.
   */
  async read(actorInput: LocalDeskActor | null | undefined, query: Partial<LocalDeskReadQuery> = {}) {
    await assertEnabled();
    const actor = assertActor(actorInput);
    const filter = query.filter ?? 'open';
    const now = Date.now();
    const todayGe = georgiaDay(new Date(now));

    const [policyRows, summaries, countRows, todayRow, orderRows, capRows] = await Promise.all([
      sql<PolicyRow[]>`
        SELECT key, value FROM harness.policies
         WHERE key LIKE 'local_desk.%' OR key IN ('local-content.floor', 'local-content.alarm')`,
      sql<StoredSummaryRow[]>`
        SELECT market, game, places, items_total, items_ready, items_open, items_failed,
               items_soft, items_hard, days_consecutive, days_stored, owner_live
          FROM harness.local_desk_summaries`,
      sql<Array<{ market: string; open_n: number; failed_n: number }>>`
        SELECT c.market,
               count(*) FILTER (WHERE NOT c.has_failed)::int AS open_n,
               count(*) FILTER (WHERE c.has_failed)::int AS failed_n
          FROM harness.local_desk_cards c
         WHERE c.out_at IS NULL
           ${query.game ? sql`AND c.challenge_type = ${query.game}` : sql``}
           AND NOT EXISTS (
             SELECT 1 FROM harness.content_marks m
              WHERE m.game = 'local-' || c.challenge_type
                AND m.shelf = 'home:' || c.market
                AND m.item_id = c.question_id::text
                AND m.member_id = ${actor.id}
           )
         GROUP BY c.market`,
      sql<Array<{ n: number }>>`
        SELECT count(*)::int AS n
          FROM harness.local_desk_decisions
         WHERE editor_id = ${actor.id}::uuid
           AND undone_at IS NULL
           AND (created_at AT TIME ZONE 'Asia/Tbilisi')::date = ${todayGe}::date`,
      sql<StoredOrderRow[]>`
        SELECT id, name, game, market, wanted, difficulty, topic, state, night_day::text AS night_day, editor_name, created_at
          FROM harness.local_desk_orders
         WHERE created_at > now() - interval '14 days'
         ORDER BY created_at DESC
         LIMIT 40`,
      sql<Array<{ game: string; market: string; total: number }>>`
        SELECT game, market, coalesce(sum(wanted), 0)::int AS total
          FROM harness.local_desk_orders
         WHERE night_day = ${todayGe}::date AND state <> 'cancelled'
         GROUP BY game, market`,
    ]);

    const policies = new Map(policyRows.map((r) => [r.key, r.value]));
    const floor = typeof policies.get('local-content.floor') === 'number'
      ? Math.floor(policies.get('local-content.floor') as number)
      : DEFAULT_FLOOR;
    const alarm = typeof policies.get('local-content.alarm') === 'number'
      ? Math.floor(policies.get('local-content.alarm') as number)
      : DEFAULT_ALARM;

    const knownMarkets = summaries.map((s) => s.market);
    const openCountsByCountry = buildReviewCountsMap(
      knownMarkets,
      countRows.map((r) => ({ market: r.market, n: r.open_n })),
    );
    const failedCountsByCountry = buildReviewCountsMap(
      knownMarkets,
      countRows.map((r) => ({ market: r.market, n: r.failed_n })),
    );
    const activeCountRows = countRows.map((r) => ({
      market: r.market,
      n: filter === 'open' ? r.open_n : filter === 'failed' ? r.failed_n : r.open_n + r.failed_n,
    }));
    const reviewCountsByCountry = buildReviewCountsMap(knownMarkets, activeCountRows);
    const reviewedToday = todayRow[0]?.n ?? 0;

    const selectedCountry = query.country
      ?? COUNTRY_ORDER.find((c) => (openCountsByCountry[c] ?? 0) > 0)
      ?? Object.keys(openCountsByCountry).sort()[0]
      ?? 'ge';
    const reviewTotal = reviewCountsByCountry[selectedCountry] ?? 0;
    const openTotal = openCountsByCountry[selectedCountry] ?? 0;
    const failedTotal = failedCountsByCountry[selectedCountry] ?? 0;

    // Default (`filter = 'open'`) serves ONLY the open/ready items first; failed items appear ONLY behind `?filter=failed` with their reason.
    const failedClause =
      filter === 'open' ? sql`AND c.has_failed = false`
        : filter === 'failed' ? sql`AND c.has_failed = true`
          : sql``;

    // Fetch ONLY one page of 20 pre-built cards + agent row (if seat connected)
    const [cards, agent, gameRows] = await Promise.all([
      sql<StoredCardRow[]>`
        SELECT c.challenge_type, c.market, c.question_id, c.difficulty, c.all_passed, c.has_failed,
               c.blocked_reason, c.blocked_reason_ka, c.preview_en, c.preview_ka, c.proof, c.checks,
               c.live_for_all, c.out_at, c.created_at
          FROM harness.local_desk_cards c
         WHERE c.market = ${selectedCountry}
           AND c.out_at IS NULL
           ${failedClause}
           ${query.game ? sql`AND c.challenge_type = ${query.game}` : sql``}
           AND NOT EXISTS (
             SELECT 1 FROM harness.content_marks m
              WHERE m.game = 'local-' || c.challenge_type
                AND m.shelf = 'home:' || c.market
                AND m.item_id = c.question_id::text
                AND m.member_id = ${actor.id}
           )
         ORDER BY c.sort_order, c.question_id
         LIMIT ${REVIEW_PAGE_SIZE}`,
      loadAgent(policies),
      sql<Array<{ game: string; open_n: number; failed_n: number }>>`
        SELECT c.challenge_type AS game, count(*) FILTER (WHERE NOT c.has_failed)::int AS open_n, count(*) FILTER (WHERE c.has_failed)::int AS failed_n
          FROM harness.local_desk_cards c
         WHERE c.market = ${selectedCountry} AND c.out_at IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM harness.content_marks m
              WHERE m.game = 'local-' || c.challenge_type
                AND m.shelf = 'home:' || c.market
                AND m.item_id = c.question_id::text
                AND m.member_id = ${actor.id}
           )
         GROUP BY 1`,
    ]);

    const reviewQueue = cards.map((card) => {
      const gMeta = GAME_META[card.challenge_type];
      const cMeta = COUNTRY_META[card.market];
      const rel = relativeTime(new Date(card.created_at), now);
      return {
        id: card.question_id,
        country: card.market,
        game: card.challenge_type,
        gameName: gMeta.name,
        gameNameKa: gMeta.nameKa,
        level: card.difficulty,
        where: gMeta.whereEn(cMeta?.name ?? card.market.toUpperCase()),
        whereKa: gMeta.whereKa(cMeta?.nameKa ?? card.market.toUpperCase()),
        madeBy: 'HQ local pipeline',
        madeAt: rel.en,
        madeAtKa: rel.ka,
        ...(card.blocked_reason ? { blockedReason: card.blocked_reason } : {}),
        ...(card.blocked_reason_ka ? { blockedReasonKa: card.blocked_reason_ka } : {}),
        previewEn: card.preview_en,
        previewKa: card.preview_ka,
        proof: card.proof,
        checks: card.checks,
      };
    });

    const codes = [...new Set([...COUNTRY_ORDER, ...summaries.map((s) => s.market)])];
    const countries = codes.map((code) => {
      const meta = COUNTRY_META[code] ?? {
        name: code.toUpperCase(),
        nameKa: code.toUpperCase(),
        flag: '🏳️',
        firstWave: false,
      };
      const mine = summaries.filter((s) => s.market === code);
      return {
        code,
        name: meta.name,
        nameKa: meta.nameKa,
        flag: meta.flag,
        ownerLive: mine.some((s) => s.owner_live),
        shortGames: mine.filter((s) => shortageFromSummary(s, floor).missing > 0).length,
        firstWave: meta.firstWave,
        reviewCount: reviewCountsByCountry[code] ?? 0,
      };
    });

    const needs = buildNeedsFromSummaries(summaries, floor);
    const madeBatches = buildMadeBatchesFromSummaries(summaries);

    const liveDays = summaries.filter((s) => s.owner_live).reduce((sum, s) => sum + s.days_consecutive, 0);
    const builtSwitchedOffDays = summaries
      .filter((s) => !s.owner_live && s.game === 'ticTacToe')
      .reduce((sum, s) => sum + s.days_stored, 0);
    const openQuestions = summaries
      .filter((s) => s.game !== 'ticTacToe')
      .reduce((sum, s) => sum + s.items_open, 0);
    const failedQuestions = summaries
      .filter((s) => s.game !== 'ticTacToe')
      .reduce((sum, s) => sum + s.items_failed, 0);

    const usedTotalTonight = capRows.reduce((s, r) => s + r.total, 0);
    const usedByGameCountry: Record<string, number> = {};
    for (const r of capRows) usedByGameCountry[`${r.game}:${r.market}`] = r.total;

    return {
      takenAt: new Date(now).toISOString(),
      targetDays: floor,
      alarmDays: alarm,
      selectedCountry,
      selectedGame: query.game ?? null,
      /** Whether orders and own ideas are taken, and whether a wrong fact in a question everybody gets is reported. */
      canOrder: policies.get('local_desk.orders_on') === true,
      reportsLive: policies.get('local_desk.report_live') === true,
      openCountsByGame: Object.fromEntries(gameRows.map((g) => [g.game, g.open_n])),
      failedCountsByGame: Object.fromEntries(gameRows.map((g) => [g.game, g.failed_n])),
      filter,
      pageSize: REVIEW_PAGE_SIZE,
      reviewTotal,
      openTotal,
      failedTotal,
      hasMore: reviewTotal > reviewQueue.length,
      reviewCountsByCountry,
      openCountsByCountry,
      failedCountsByCountry,
      reviewedToday,
      agent,
      countries,
      needs,
      reviewQueue,
      orders: orderRows.map((r) => ({
        id: r.id,
        name: r.name,
        game: r.game,
        gameName: GAME_META[r.game].name,
        gameNameKa: GAME_META[r.game].nameKa,
        market: r.market,
        wanted: r.wanted,
        difficulty: r.difficulty,
        topic: r.topic,
        state: r.state,
        nightDay: r.night_day,
        by: r.editor_name,
        createdAt: r.created_at.toISOString(),
      })),
      nightlyCap: {
        nightDay: todayGe,
        maxTotal: MAX_ITEMS_PER_NIGHT,
        usedTotal: usedTotalTonight,
        remainingTotal: Math.max(0, MAX_ITEMS_PER_NIGHT - usedTotalTonight),
        maxPerGameCountry: MAX_ITEMS_PER_GAME_COUNTRY_NIGHT,
        usedByGameCountry,
      },
      madeSummary: {
        liveDays,
        builtSwitchedOffDays,
        openQuestions,
        failedQuestions,
      },
      madeBatches,
    };
  },

  /**
   * Step 2 review press: touches ONLY this card's own rows & counters (O(1)).
   * - Decision 5: "This fact is wrong" logs to harness.local_desk_fact_flags; writes public.game_reports
   *   ONLY when `local_desk.report_live` policy is true (starts OFF).
   * - Decision 7: records exact applied_mark_at / applied_check_at / applied_out_at for safe Undo.
   */
  async review(itemId: string, body: LocalDeskReviewBody, actorInput: LocalDeskActor | null | undefined) {
    await assertEnabled();
    const actor = assertActor(actorInput);
    const mapped = mapReviewToMark(body);

    const committed = await withStatementTimeout(async (tx) => {
      const db = tx as unknown as Db;
      const [card] = await db<StoredCardRow[]>`
        SELECT challenge_type, market, question_id, difficulty, all_passed, has_failed,
               blocked_reason, blocked_reason_ka, preview_en, preview_ka, proof, checks,
               live_for_all, out_at, created_at
          FROM harness.local_desk_cards
         WHERE market = ${body.market}
           AND challenge_type = ${body.game}
           AND question_id = ${itemId}::uuid
           AND out_at IS NULL
         FOR UPDATE`;
      if (!card) throw new NotFoundError('Item not found.');

      if (body.action === 'good' && card.has_failed) {
        throw new ValidationError('This item failed an automatic check and cannot be marked good.');
      }

      const markGame = contentMarkGame(body.game);
      const markShelf = contentMarkShelf(body.market);
      const titleText = (card.preview_en.prompt || card.preview_en.heading || itemId).trim().slice(0, TITLE);

      const [prevMark] = await db<StoredMarkPreImage[]>`
        SELECT game, shelf, item_id, mark, reasons, note, title, lines, tags, made_by, member, member_id,
               marked_at::text AS marked_at, settled_by, settled_at::text AS settled_at
          FROM harness.content_marks
         WHERE game = ${markGame} AND shelf = ${markShelf} AND item_id = ${itemId} AND member_id = ${actor.id}
         FOR UPDATE`;
      // Decision 6A: server refuses a second decision on an already-decided card so it can never count twice.
      if (prevMark) {
        throw new ConflictError('Already done.');
      }

      // One millisecond-precision timestamp written to every row touched by this decision (avoids JS Date microsecond drift).
      const [{ ts: decisionTs }] = await db<Array<{ ts: string }>>`SELECT date_trunc('milliseconds', now())::text AS ts`;

      await db`
        INSERT INTO harness.content_marks (game, shelf, item_id, mark, reasons, note, title, lines, tags, made_by, member, member_id, marked_at, settled_by, settled_at)
        VALUES (
          ${markGame}, ${markShelf}, ${itemId}, ${mapped.mark}, ${mapped.reasons}::text[], ${mapped.note},
          ${titleText}, ${db.json([])}, ${[body.market, card.difficulty]}::text[],
          ${HOME_GAMES[body.game].name}, ${actor.name}, ${actor.id}, ${decisionTs}::timestamptz, NULL, NULL
        )`;

      const appliedMarkAt = decisionTs;
      let prevHomeItems: StoredHomeItemPreImage[] = [];
      let prevCheck: StoredCheckPreImage | null = null;
      let appliedCheckAt: string | null = null;
      let appliedOutAt: string | null = null;
      let reportId: string | null = null;

      if (mapped.hardStop) {
        appliedOutAt = decisionTs;

        // Snapshot all active cards for this (game, question_id) across markets
        const activeCards = await db<Array<{ market: string; difficulty: 'easy' | 'medium' | 'hard'; all_passed: boolean; has_failed: boolean; ready_at: string | null }>>`
          SELECT c.market, c.difficulty, c.all_passed, c.has_failed, h.ready_at::text AS ready_at
            FROM harness.local_desk_cards c
            LEFT JOIN daily_home_items h
              ON h.challenge_type = c.challenge_type AND h.market = c.market AND h.question_id = c.question_id
           WHERE c.challenge_type = ${body.game}
             AND c.question_id = ${itemId}::uuid
             AND c.out_at IS NULL
           FOR UPDATE OF c`;

        prevHomeItems = activeCards.map((r) => ({
          market: r.market,
          difficulty: r.difficulty,
          ready_at: r.ready_at,
          all_passed: r.all_passed,
          has_failed: r.has_failed,
        }));

        await db`
          UPDATE harness.local_desk_cards
             SET out_at = ${appliedOutAt}::timestamptz, updated_at = ${appliedOutAt}::timestamptz
           WHERE challenge_type = ${body.game}
             AND question_id = ${itemId}::uuid
             AND out_at IS NULL`;

        await db`
          UPDATE daily_home_items
             SET out_at = ${appliedOutAt}::timestamptz, ready_at = NULL
           WHERE challenge_type = ${body.game}
             AND question_id = ${itemId}::uuid
             AND out_at IS NULL`;

        // Decision 6D: update ONLY inventory counters in O(1); shortages are computed on read from these counters.
        for (const r of activeCards) {
          const dReady = r.all_passed ? 1 : 0;
          const dFailed = !r.all_passed && r.has_failed ? 1 : 0;
          const dOpen = !r.all_passed && !r.has_failed ? 1 : 0;
          const dHard = !r.has_failed && r.difficulty === 'hard' ? 1 : 0;
          const dSoft = !r.has_failed && r.difficulty !== 'hard' ? 1 : 0;
          await db`
            UPDATE harness.local_desk_summaries
               SET items_total = greatest(0, items_total - 1),
                   items_ready = greatest(0, items_ready - ${dReady}),
                   items_open = greatest(0, items_open - ${dOpen}),
                   items_failed = greatest(0, items_failed - ${dFailed}),
                   items_soft = greatest(0, items_soft - ${dSoft}),
                   items_hard = greatest(0, items_hard - ${dHard}),
                   updated_at = now()
             WHERE market = ${r.market} AND game = ${body.game}`;
        }

        // Snapshot existing point-b check (if any) and record editor stop
        const [existingCheck] = await db<StoredCheckPreImage[]>`
          SELECT challenge_type, question_id, point, market, passed, checked_by, guess, note, url, seen,
                 checked_at::text AS checked_at
            FROM harness.home_item_checks
           WHERE challenge_type = ${body.game} AND question_id = ${itemId}::uuid AND point = 'b' AND market = ''
           FOR UPDATE`;
        prevCheck = existingCheck ?? null;

        const seenHash = existingCheck?.seen ?? '00000000000000000000000000000000';
        await db`
          INSERT INTO harness.home_item_checks (challenge_type, question_id, point, market, passed, checked_by, guess, note, seen, checked_at)
          VALUES (${body.game}, ${itemId}::uuid, 'b', '', false, ${`person:${actor.id}`.slice(0, 80)}, false, ${mapped.note.slice(0, 600)}, ${seenHash}, ${decisionTs}::timestamptz)
          ON CONFLICT (question_id, challenge_type, point, market) DO UPDATE
            SET passed = false, checked_by = excluded.checked_by, guess = false, note = excluded.note, url = NULL, checked_at = ${decisionTs}::timestamptz`;
        appliedCheckAt = decisionTs;
      }

      const [decision] = await db<Array<{ id: string }>>`
        INSERT INTO harness.local_desk_decisions (
          editor_id, editor_name, game, market, question_id, action, reason, note,
          prev_mark, prev_home_items, prev_check, applied_mark_at, applied_check_at, applied_out_at
        )
        VALUES (
          ${actor.id}::uuid, ${actor.name}, ${body.game}, ${body.market}, ${itemId}::uuid,
          ${body.action}, ${body.reason ?? null}, ${mapped.note},
          ${prevMark ? db.json(prevMark as never) : null},
          ${db.json(prevHomeItems as never)},
          ${prevCheck ? db.json(prevCheck as never) : null},
          ${appliedMarkAt}::timestamptz,
          ${appliedCheckAt ? db`${appliedCheckAt}::timestamptz` : db`NULL`},
          ${appliedOutAt ? db`${appliedOutAt}::timestamptz` : db`NULL`}
        )
        RETURNING id`;
      const decisionId = decision!.id;

      // Decision 5: always record in desk's own flag table; write public.game_reports ONLY when local_desk.report_live = true
      if (mapped.hardStop) {
        const [liveSwitch] = await db<Array<{ value: unknown }>>`
          SELECT value FROM harness.policies WHERE key = 'local_desk.report_live'`;
        const reportLiveOn = liveSwitch?.value === true;

        if (reportLiveOn && card.live_for_all) {
          const target = reportTargetForGame(body.game);
          const comment = `[Local Desk · ${actor.name} (${body.market})] ${mapped.note}`.slice(0, 300);
          const [rep] = await db<Array<{ id: string }>>`
            INSERT INTO public.game_reports (
              game, place, context, shelf, item_id, kind, comment, locale, user_id, source_ref
            )
            VALUES (
              ${target.game}, 'daily', 'local-desk', ${target.shelf}, ${itemId},
              'question_wrong', ${comment}, 'en', ${actor.id}::uuid, ${`local-desk:${decisionId}`}
            )
            ON CONFLICT DO NOTHING
            RETURNING id`;
          if (rep?.id) {
            reportId = rep.id;
            await db`UPDATE harness.local_desk_decisions SET report_id = ${reportId}::uuid WHERE id = ${decisionId}::uuid`;
          }
        }

        await db`
          INSERT INTO harness.local_desk_fact_flags (
            decision_id, game, market, question_id, editor_id, editor_name, note, live_for_all, sent_to_live_report_id
          )
          VALUES (
            ${decisionId}::uuid, ${body.game}, ${body.market}, ${itemId}::uuid,
            ${actor.id}::uuid, ${actor.name}, ${mapped.note}, ${card.live_for_all}, ${reportId}
          )`;
      }

      return {
        decisionId,
        itemId,
        game: body.game,
        market: body.market,
        action: body.action,
        mark: mapped.mark,
        hardStop: mapped.hardStop,
        removedMarkets: prevHomeItems.map((h) => h.market),
        reportedToCheckLine: reportId !== null,
        reportId,
        by: actor.name,
      };
    }, READ_MS);

    let desk: Awaited<ReturnType<typeof this.read>> | null = null;
    try {
      desk = await this.read(actor, { country: body.market });
    } catch (err) {
      logger.warn({ err, country: body.market, editorId: actor.id }, 'Local desk post-commit view refresh failed after review');
    }
    return {
      ...committed,
      reviewTotal: desk?.reviewTotal ?? null,
      reviewCountsByCountry: desk?.reviewCountsByCountry ?? null,
      reviewedToday: desk?.reviewedToday ?? null,
      desk,
      refreshFailed: desk === null,
    };
  },

  /**
   * Decision 7 Undo: verifies that EVERY row touched by this decision is STILL exactly as this
   * decision left it (`applied_mark_at`, `applied_check_at`, `applied_out_at`, unread report).
   * If anything changed since, refuses with 409 "Changed since, not undone." and modifies nothing.
   */
  async undoDecision(decisionId: string, actorInput: LocalDeskActor | null | undefined) {
    await assertEnabled();
    const actor = assertActor(actorInput);

    const committed = await withStatementTimeout(async (tx) => {
      const db = tx as unknown as Db;
      const [dec] = await db<
        Array<{
          id: string;
          editor_id: string;
          game: LocalDeskGame;
          market: string;
          question_id: string;
          action: string;
          reason: string | null;
          prev_mark: StoredMarkPreImage | null;
          prev_home_items: StoredHomeItemPreImage[];
          prev_check: StoredCheckPreImage | null;
          applied_mark_at: string | null;
          applied_check_at: string | null;
          applied_out_at: string | null;
          report_id: string | null;
          undone_at: Date | null;
        }>
      >`
        SELECT id, editor_id, game, market, question_id, action, reason,
               prev_mark, prev_home_items, prev_check,
               applied_mark_at::text AS applied_mark_at,
               applied_check_at::text AS applied_check_at,
               applied_out_at::text AS applied_out_at,
               report_id, undone_at
          FROM harness.local_desk_decisions
         WHERE id = ${decisionId}::uuid
         FOR UPDATE`;

      if (!dec) throw new NotFoundError('Decision not found.');
      if (dec.editor_id !== actor.id) {
        throw new AuthorizationError('You can only undo your own decisions.');
      }
      if (dec.undone_at !== null) {
        throw new ValidationError('This decision was already undone.');
      }

      const markGame = contentMarkGame(dec.game);
      const markShelf = contentMarkShelf(dec.market);
      const wasHardStop = dec.action === 'not_good' && dec.reason === 'fact_wrong';

      // ── Decision 7: Verify EVERY row touched by this decision is STILL present AND unchanged ──
      // Also checks settled_by IS NULL AND settled_at IS NULL so an HQ settlement blocks Undo.
      const [curMark] = await db<Array<{ same: boolean }>>`
        SELECT (
          settled_by IS NULL
          AND settled_at IS NULL
          AND (${dec.applied_mark_at ? db`marked_at = ${dec.applied_mark_at}::timestamptz` : db`true`})
        ) AS same
          FROM harness.content_marks
         WHERE game = ${markGame} AND shelf = ${markShelf}
           AND item_id = ${dec.question_id} AND member_id = ${actor.id}
         FOR UPDATE`;
      if (!curMark || !curMark.same) {
        throw new ConflictError('Changed since, not undone.');
      }

      const marketsToRestore = Array.isArray(dec.prev_home_items) ? dec.prev_home_items : [];
      if (wasHardStop) {
        if (dec.applied_check_at) {
          const expectedBy = `person:${actor.id}`.slice(0, 80);
          const [curCheck] = await db<Array<{ same: boolean }>>`
            SELECT (checked_by = ${expectedBy} AND passed = false AND checked_at = ${dec.applied_check_at}::timestamptz) AS same
              FROM harness.home_item_checks
             WHERE challenge_type = ${dec.game} AND question_id = ${dec.question_id}::uuid
               AND point = 'b' AND market = ''
             FOR UPDATE`;
          if (!curCheck || !curCheck.same) {
            throw new ConflictError('Changed since, not undone.');
          }
        }

        if (dec.applied_out_at && marketsToRestore.length > 0) {
          const markets = marketsToRestore.map((m) => m.market);
          const curCards = await db<Array<{ same: boolean }>>`
            SELECT (out_at = ${dec.applied_out_at}::timestamptz) AS same
              FROM harness.local_desk_cards
             WHERE challenge_type = ${dec.game} AND question_id = ${dec.question_id}::uuid
               AND market = ANY(${db.array(markets)}::text[])
             FOR UPDATE`;
          if (curCards.length !== markets.length || curCards.some((c) => !c.same)) {
            throw new ConflictError('Changed since, not undone.');
          }
          // Every touched daily_home_items row MUST still exist and carry this decision's out_at.
          const curItems = await db<Array<{ same: boolean }>>`
            SELECT (out_at = ${dec.applied_out_at}::timestamptz) AS same
              FROM daily_home_items
             WHERE challenge_type = ${dec.game} AND question_id = ${dec.question_id}::uuid
               AND market = ANY(${db.array(markets)}::text[])
             FOR UPDATE`;
          if (curItems.length !== markets.length || curItems.some((r) => !r.same)) {
            throw new ConflictError('Changed since, not undone.');
          }
          // Every touched summary row MUST still exist before incrementing.
          const curSummaries = await db<Array<{ market: string }>>`
            SELECT market FROM harness.local_desk_summaries
             WHERE game = ${dec.game} AND market = ANY(${db.array(markets)}::text[])
             FOR UPDATE`;
          if (curSummaries.length !== markets.length) {
            throw new ConflictError('Changed since, not undone.');
          }
        }

        const [curFlag] = await db<Array<{ undone_at: Date | null }>>`
          SELECT undone_at FROM harness.local_desk_fact_flags
           WHERE decision_id = ${decisionId}::uuid
           FOR UPDATE`;
        if (!curFlag || curFlag.undone_at !== null) {
          throw new ConflictError('Changed since, not undone.');
        }

        if (dec.report_id) {
          const [curRep] = await db<Array<{ read_at: Date | null }>>`
            SELECT read_at FROM public.game_reports WHERE id = ${dec.report_id}::uuid FOR UPDATE`;
          if (!curRep || curRep.read_at !== null) {
            throw new ConflictError('Changed since, not undone.');
          }
        }
      }

      // ── All rows still match: safe to restore exact pre-images ──
      if (dec.prev_mark) {
        const pm = dec.prev_mark;
        await db`
          INSERT INTO harness.content_marks (
            game, shelf, item_id, mark, reasons, note, title, lines, tags, made_by, member, member_id,
            marked_at, settled_by, settled_at
          )
          VALUES (
            ${pm.game}, ${pm.shelf}, ${pm.item_id}, ${pm.mark}, ${pm.reasons}::text[], ${pm.note},
            ${pm.title}, ${db.json(pm.lines as never)}, ${pm.tags}::text[], ${pm.made_by}, ${pm.member}, ${pm.member_id},
            ${pm.marked_at}::timestamptz, ${pm.settled_by}, ${pm.settled_at ? db`${pm.settled_at}::timestamptz` : db`NULL`}
          )
          ON CONFLICT (game, shelf, item_id, member_id) DO UPDATE
            SET mark = excluded.mark, reasons = excluded.reasons, note = excluded.note, title = excluded.title,
                lines = excluded.lines, tags = excluded.tags, made_by = excluded.made_by, member = excluded.member,
                marked_at = excluded.marked_at, settled_by = excluded.settled_by, settled_at = excluded.settled_at`;
      } else {
        await db`
          DELETE FROM harness.content_marks
           WHERE game = ${markGame} AND shelf = ${markShelf}
             AND item_id = ${dec.question_id} AND member_id = ${actor.id}`;
      }

      if (wasHardStop) {
        if (dec.prev_check) {
          const pc = dec.prev_check;
          await db`
            INSERT INTO harness.home_item_checks (
              challenge_type, question_id, point, market, passed, checked_by, guess, note, url, seen, checked_at
            )
            VALUES (
              ${pc.challenge_type}, ${pc.question_id}::uuid, ${pc.point}, ${pc.market}, ${pc.passed},
              ${pc.checked_by}, ${pc.guess}, ${pc.note}, ${pc.url}, ${pc.seen}, ${pc.checked_at}::timestamptz
            )
            ON CONFLICT (question_id, challenge_type, point, market) DO UPDATE
              SET passed = excluded.passed, checked_by = excluded.checked_by, guess = excluded.guess,
                  note = excluded.note, url = excluded.url, seen = excluded.seen, checked_at = excluded.checked_at`;
        } else {
          await db`
            DELETE FROM harness.home_item_checks
             WHERE challenge_type = ${dec.game}
               AND question_id = ${dec.question_id}::uuid
               AND point = 'b' AND market = ''
               AND checked_by = ${`person:${actor.id}`.slice(0, 80)}`;
        }

        for (const h of marketsToRestore) {
          await db`
            UPDATE daily_home_items
               SET out_at = NULL,
                   ready_at = ${h.ready_at ? db`${h.ready_at}::timestamptz` : db`NULL`}
             WHERE challenge_type = ${dec.game}
               AND market = ${h.market}
               AND question_id = ${dec.question_id}::uuid`;

          await db`
            UPDATE harness.local_desk_cards
               SET out_at = NULL, updated_at = now()
             WHERE challenge_type = ${dec.game}
               AND market = ${h.market}
               AND question_id = ${dec.question_id}::uuid`;

          const dReady = h.all_passed ? 1 : 0;
          const dFailed = !h.all_passed && h.has_failed ? 1 : 0;
          const dOpen = !h.all_passed && !h.has_failed ? 1 : 0;
          const dHard = !h.has_failed && h.difficulty === 'hard' ? 1 : 0;
          const dSoft = !h.has_failed && h.difficulty !== 'hard' ? 1 : 0;
          await db`
            UPDATE harness.local_desk_summaries
               SET items_total = items_total + 1,
                   items_ready = items_ready + ${dReady},
                   items_open = items_open + ${dOpen},
                   items_failed = items_failed + ${dFailed},
                   items_soft = items_soft + ${dSoft},
                   items_hard = items_hard + ${dHard},
                   updated_at = now()
             WHERE market = ${h.market} AND game = ${dec.game}`;
        }

        await db`
          UPDATE harness.local_desk_fact_flags
             SET undone_at = now()
           WHERE decision_id = ${decisionId}::uuid`;

        if (dec.report_id) {
          await db`DELETE FROM public.game_reports WHERE id = ${dec.report_id}::uuid AND read_at IS NULL`;
        }
      }

      await db`
        UPDATE harness.local_desk_decisions
           SET undone_at = now()
         WHERE id = ${decisionId}::uuid`;

      return {
        decisionId,
        itemId: dec.question_id,
        game: dec.game,
        market: dec.market,
        country: dec.market,
        undone: true,
        restoredMarkets: wasHardStop ? marketsToRestore.map((h) => h.market) : [],
      };
    }, READ_MS);

    let desk: Awaited<ReturnType<typeof this.read>> | null = null;
    try {
      desk = await this.read(actor, { country: committed.market });
    } catch (err) {
      logger.warn({ err, country: committed.market, editorId: actor.id }, 'Local desk post-commit view refresh failed after undo');
    }
    return {
      ...committed,
      reviewTotal: desk?.reviewTotal ?? null,
      reviewCountsByCountry: desk?.reviewCountsByCountry ?? null,
      reviewedToday: desk?.reviewedToday ?? null,
      desk,
      refreshFailed: desk === null,
    };
  },

  /** Step 3: "Make these" order creation with strict nightly caps (5/game+country, 20/night). */
  async createOrder(body: LocalDeskCreateOrderBody, actorInput: LocalDeskActor | null | undefined) {
    await assertEnabled();
    const actor = assertActor(actorInput);
    await assertOrdersOn();

    if (!(ORDERABLE_GAMES as readonly string[]).includes(body.game)) {
      const meta = GAME_META[body.game];
      throw new ValidationError(meta?.makerNote ?? `${body.game} cannot be started from HQ yet.`);
    }
    const game = body.game as OrderableGame;
    const nightDay = georgiaDay();
    const cMeta = COUNTRY_META[body.market];
    const gMeta = GAME_META[game];
    const orderName = body.name?.trim() || `${cMeta?.name ?? body.market.toUpperCase()} · ${body.count} ${gMeta.unit}`;

    const created = await withStatementTimeout(async (tx) => {
      const db = tx as unknown as Db;
      await db`SELECT pg_advisory_xact_lock(hashtext(${ORDER_LOCK}))`;

      const [totals] = await db<Array<{ total: number; pair: number }>>`
        SELECT coalesce(sum(wanted), 0)::int AS total,
               coalesce(sum(wanted) FILTER (WHERE game = ${game} AND market = ${body.market}), 0)::int AS pair
          FROM harness.local_desk_orders
         WHERE night_day = ${nightDay}::date AND state <> 'cancelled'`;

      const capErr = checkNightlyOrderCap({
        wanted: body.count,
        usedTotalTonight: totals?.total ?? 0,
        usedForGameCountryTonight: totals?.pair ?? 0,
      });
      if (capErr) throw new ValidationError(capErr);

      const [order] = await db<StoredOrderRow[]>`
        INSERT INTO harness.local_desk_orders (
          name, game, market, wanted, difficulty, topic, state, night_day, brief_id, editor_id, editor_name
        )
        VALUES (
          ${orderName.slice(0, 160)}, ${game}, ${body.market}, ${body.count}, ${body.difficulty},
          ${body.topic.slice(0, 500)}, 'queued', ${nightDay}::date, NULL, ${actor.id}::uuid, ${actor.name}
        )
        RETURNING id, name, game, market, wanted, difficulty, topic, state, night_day::text AS night_day, editor_name, created_at`;

      const row = order!;
      return {
        id: row.id,
        name: row.name,
        game: row.game,
        gameName: gMeta.name,
        gameNameKa: gMeta.nameKa,
        market: row.market,
        wanted: row.wanted,
        difficulty: row.difficulty,
        topic: row.topic,
        state: row.state,
        nightDay: row.night_day,
        briefId: null,
        by: row.editor_name,
        createdAt: row.created_at.toISOString(),
      };
    }, READ_MS);

    let desk: Awaited<ReturnType<typeof this.read>> | null = null;
    try {
      desk = await this.read(actor, { country: body.market });
    } catch (err) {
      logger.warn({ err, country: body.market, editorId: actor.id }, 'Local desk post-commit view refresh failed after createOrder');
    }
    return { ...created, desk, refreshFailed: desk === null };
  },

  async cancelOrder(orderId: string, actorInput: LocalDeskActor | null | undefined) {
    await assertEnabled();
    const actor = assertActor(actorInput);

    const cancelled = await withStatementTimeout(async (tx) => {
      const db = tx as unknown as Db;
      await db`SELECT pg_advisory_xact_lock(hashtext(${ORDER_LOCK}))`;

      const [existing] = await db<Array<{ id: string; market: string; state: string; editor_id: string }>>`
        SELECT id, market, state, editor_id FROM harness.local_desk_orders WHERE id = ${orderId}::uuid FOR UPDATE`;
      if (!existing) throw new NotFoundError('Order not found.');
      if (!actor.isAdmin && existing.editor_id !== actor.id) {
        throw new AuthorizationError('You can only cancel your own orders.');
      }
      if (existing.state === 'cancelled') return { id: orderId, state: 'cancelled' as const, market: existing.market };
      if (existing.state === 'done') throw new ValidationError('Completed orders cannot be cancelled.');

      await db`
        UPDATE harness.local_desk_orders
           SET state = 'cancelled', cancelled_at = now()
         WHERE id = ${orderId}::uuid`;

      return { id: orderId, state: 'cancelled' as const, market: existing.market };
    }, READ_MS);

    let desk: Awaited<ReturnType<typeof this.read>> | null = null;
    try {
      desk = await this.read(actor, { country: cancelled.market });
    } catch (err) {
      logger.warn({ err, country: cancelled.market, editorId: actor.id }, 'Local desk post-commit view refresh failed after cancelOrder');
    }
    return { ...cancelled, desk, refreshFailed: desk === null };
  },

  /** Step 4: "My own idea" — without a connected AI seat, makes zero AI calls and returns honest message. */
  async createIdea(body: LocalDeskCreateIdeaBody, actorInput: LocalDeskActor | null | undefined) {
    await assertEnabled();
    const actor = assertActor(actorInput);
    await assertOrdersOn();

    const [seatPolicy] = await sql<Array<{ value: unknown }>>`
      SELECT value FROM harness.policies WHERE key = 'local_desk.agent_seat'`;
    const seatId = typeof seatPolicy?.value === 'string' && seatPolicy.value.trim() ? seatPolicy.value.trim() : null;

    if (!seatId || !registeredIdeaPlanner) {
      const [row] = await sql<Array<{ id: string; created_at: Date }>>`
        INSERT INTO harness.local_desk_ideas (editor_id, editor_name, prompt, status)
        VALUES (${actor.id}::uuid, ${actor.name}, ${body.prompt}, 'no_seat')
        RETURNING id, created_at`;
      return {
        id: row!.id,
        seatConnected: false as const,
        status: 'no_seat' as const,
        message: 'Your agent has no AI account yet',
        messageKa: 'შენს აგენტს AI ანგარიში ჯერ არ აქვს',
        plan: null,
        createdAt: row!.created_at.toISOString(),
      };
    }

    const rawPlan = await registeredIdeaPlanner({ prompt: body.prompt, country: body.country, seatId });
    const plan = localDeskIdeaPlanSchema.parse(rawPlan);

    const [row] = await sql<Array<{ id: string; created_at: Date }>>`
      INSERT INTO harness.local_desk_ideas (editor_id, editor_name, prompt, status, plan)
      VALUES (${actor.id}::uuid, ${actor.name}, ${body.prompt}, 'planned', ${sql.json(plan as never)})
      RETURNING id, created_at`;

    return {
      id: row!.id,
      seatConnected: true as const,
      status: 'planned' as const,
      message: null,
      messageKa: null,
      plan,
      createdAt: row!.created_at.toISOString(),
    };
  },

  async confirmIdea(ideaId: string, actorInput: LocalDeskActor | null | undefined) {
    await assertEnabled();
    const actor = assertActor(actorInput);
    await assertOrdersOn();

    const [idea] = await sql<Array<{ id: string; editor_id: string; prompt: string; status: string; plan: LocalDeskIdeaPlan | null }>>`
      SELECT id, editor_id, prompt, status, plan FROM harness.local_desk_ideas WHERE id = ${ideaId}::uuid`;
    if (!idea) throw new NotFoundError('Idea not found.');
    if (!actor.isAdmin && idea.editor_id !== actor.id) {
      throw new AuthorizationError('You can only confirm your own ideas.');
    }
    if (idea.status !== 'planned' || !idea.plan) {
      throw new ValidationError('This idea does not have an AI plan ready to order yet.');
    }

    const plan = localDeskIdeaPlanSchema.parse(idea.plan);
    const orderResult = await this.createOrder(
      { game: plan.game, market: plan.country, count: plan.count, difficulty: plan.difficulty, topic: idea.prompt },
      actor,
    );

    await sql`
      UPDATE harness.local_desk_ideas
         SET status = 'ordered', order_id = ${orderResult.id}::uuid
       WHERE id = ${ideaId}::uuid`;

    return { ideaId, status: 'ordered' as const, order: orderResult, desk: orderResult.desk };
  },

  async cancelIdea(ideaId: string, actorInput: LocalDeskActor | null | undefined) {
    await assertEnabled();
    const actor = assertActor(actorInput);

    const [idea] = await sql<Array<{ id: string; editor_id: string }>>`
      SELECT id, editor_id FROM harness.local_desk_ideas WHERE id = ${ideaId}::uuid`;
    if (!idea) throw new NotFoundError('Idea not found.');
    if (!actor.isAdmin && idea.editor_id !== actor.id) {
      throw new AuthorizationError('You can only cancel your own ideas.');
    }

    await sql`UPDATE harness.local_desk_ideas SET status = 'cancelled' WHERE id = ${ideaId}::uuid`;
    return { ideaId, status: 'cancelled' as const };
  },
};
