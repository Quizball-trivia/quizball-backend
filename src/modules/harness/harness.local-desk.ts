import { AuthorizationError, NotFoundError, ValidationError } from '../../core/errors.js';
import { sql, withStatementTimeout } from '../../db/index.js';
import { releaseDay } from '../daily/daily.calendar.js';
import { marketsService } from '../markets/index.js';
import { homeChecks } from './harness.home-checks.js';
import { HOME_GAMES, seenOf, shownOf, statesOf, type CheckRow, type HomeQuestion } from './harness.home-checks.rules.js';
import { homeStock, type HomeStockLine } from './harness.home-stock.js';
import { TITLE } from './harness.marks.js';
import {
  COUNTRY_META,
  GAME_META,
  LOCAL_DESK_GAMES,
  MAX_ITEMS_PER_GAME_COUNTRY_NIGHT,
  MAX_ITEMS_PER_NIGHT,
  ORDERABLE_GAMES,
  buildNeeds,
  buildPlayerPreview,
  checkDetail,
  checkNightlyOrderCap,
  contentMarkGame,
  contentMarkShelf,
  localDeskIdeaPlanSchema,
  mapReviewToMark,
  reportTargetForGame,
  toDeskCheckState,
  type LocalDeskCreateIdeaBody,
  type LocalDeskCreateOrderBody,
  type LocalDeskGame,
  type LocalDeskGameOrDay,
  type LocalDeskIdeaPlan,
  type LocalDeskReadQuery,
  type LocalDeskReviewBody,
  type OrderableGame,
} from './harness.local-desk.pure.js';

// HQ -> Local content (Tato's desk):
// - B1: Scoped `local_editor` or `admin` actor directly from req.user — NEVER creates or requires hq.members.
// - B2: "This fact is wrong" withdraws all local rows for that challenge AND files a report into public.game_reports
//       if the question is live for everybody.
// - B3: Every decision stores full pre-images in harness.local_desk_decisions and undoes by immutable (decisionId, editorId).
// - B5: Country-scoped shelf (`home:<market>`) in harness.content_marks so one country never hides another.
// - L3: Server-side country filtering + true total counts + reviewedToday count.
// - L4: Accurate item counts via missingIfOpenPass and real stored days for builtSwitchedOffDays.
// - L5: Proof matches current `seenOf('a', row)` only; full Countdown answers returned.
// - Step 3: Orders ("Make these") with nightly caps (5 per game+country, 20 total/night) + cancel.
// - Step 4: "My own idea" endpoint; returns honest "Your agent has no AI account yet" while seat is unconnected.

type Db = typeof sql;
const READ_MS = 15_000;
const REVIEW_LIMIT = 40;
const ORDER_LOCK = 'local-desk-orders';
const COUNTRY_ORDER = ['ge', 'tr', 'es', 'it', 'uk', 'fr', 'de', 'br'] as const;

export interface LocalDeskActor {
  id: string;
  name: string;
  role: string;
}

export type IdeaPlanner = (input: {
  prompt: string;
  country?: string;
  seatId: string;
}) => Promise<LocalDeskIdeaPlan>;

let registeredIdeaPlanner: IdeaPlanner | null = null;
/** Optional runtime hook for Step 5 once a Claude seat is connected; tests may inject a mock planner. */
export function setLocalDeskIdeaPlanner(planner: IdeaPlanner | null): void {
  registeredIdeaPlanner = planner;
}

function assertActor(actor: LocalDeskActor | null | undefined): LocalDeskActor {
  if (!actor || !actor.id || (actor.role !== 'admin' && actor.role !== 'local_editor')) {
    throw new AuthorizationError('Only Local Desk editors and admins can use Local Desk.');
  }
  const name = actor.name.trim() || actor.id;
  return { id: actor.id, name, role: actor.role };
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
  const used = typeof sevenDay?.utilization === 'number' ? Math.round(sevenDay.utilization * 100) : 0;
  const reset = formatReset(sevenDay?.resets_at);
  const full = seat.state === 'limit' || used >= seat.soft_pct;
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

interface RawReviewRow extends HomeQuestion {
  game: LocalDeskGame;
  market: string;
  why: string;
  created_at: Date;
}

async function loadReviewState(actorId: string, query: LocalDeskReadQuery, now: number) {
  const todayGe = georgiaDay(new Date(now));

  return withStatementTimeout(async (tx) => {
    const db = tx as unknown as Db;

    // L3: true per-country pending counts from DB (never truncated by REVIEW_LIMIT)
    const countRows = await db<Array<{ market: string; n: number }>>`
      SELECT h.market, count(*)::int AS n
        FROM daily_home_items h
        JOIN questions q ON q.id = h.question_id
        JOIN question_payloads qp ON qp.question_id = q.id
       WHERE h.out_at IS NULL
         AND h.challenge_type = ANY(${db.array([...LOCAL_DESK_GAMES])}::text[])
         ${query.game ? db`AND h.challenge_type = ${query.game}` : db``}
         AND q.status = 'published' AND q.visibility = 'public' AND q.ranked_eligible = true
         AND NOT EXISTS (
           SELECT 1 FROM harness.content_marks m
            WHERE m.game = 'local-' || h.challenge_type
              AND m.shelf = 'home:' || h.market
              AND m.item_id = h.question_id::text
              AND m.member_id = ${actorId}
         )
       GROUP BY h.market`;

    const reviewCountsByCountry: Record<string, number> = {};
    for (const r of countRows) reviewCountsByCountry[r.market] = r.n;

    const [todayRow] = await db<Array<{ n: number }>>`
      SELECT count(*)::int AS n
        FROM harness.local_desk_decisions
       WHERE editor_id = ${actorId}::uuid
         AND undone_at IS NULL
         AND (created_at AT TIME ZONE 'Asia/Tbilisi')::date = ${todayGe}::date`;
    const reviewedToday = todayRow?.n ?? 0;

    // Selected country defaults to requested country, or first country with items (GE -> TR -> others), or 'ge'
    const selectedCountry = query.country
      ?? COUNTRY_ORDER.find((c) => (reviewCountsByCountry[c] ?? 0) > 0)
      ?? Object.keys(reviewCountsByCountry).sort()[0]
      ?? 'ge';

    const reviewTotal = reviewCountsByCountry[selectedCountry] ?? 0;

    const candidates = await db<RawReviewRow[]>`
      SELECT h.challenge_type AS game, h.market, h.why, h.created_at,
             q.id, q.difficulty, q.prompt, qp.payload
        FROM daily_home_items h
        JOIN questions q ON q.id = h.question_id
        JOIN question_payloads qp ON qp.question_id = q.id
       WHERE h.out_at IS NULL
         AND h.market = ${selectedCountry}
         AND h.challenge_type = ANY(${db.array([...LOCAL_DESK_GAMES])}::text[])
         ${query.game ? db`AND h.challenge_type = ${query.game}` : db``}
         AND q.status = 'published' AND q.visibility = 'public' AND q.ranked_eligible = true
         AND NOT EXISTS (
           SELECT 1 FROM harness.content_marks m
            WHERE m.game = 'local-' || h.challenge_type
              AND m.shelf = 'home:' || h.market
              AND m.item_id = h.question_id::text
              AND m.member_id = ${actorId}
         )
       ORDER BY
         h.ready_at NULLS FIRST,
         h.created_at DESC,
         h.question_id
       LIMIT ${REVIEW_LIMIT}`;

    if (candidates.length === 0) {
      return { selectedCountry, reviewTotal, reviewCountsByCountry, reviewedToday, reviewQueue: [] };
    }

    const ids = [...new Set(candidates.map((c) => c.id))];
    const checks = await db<Array<CheckRow & { game: string; id: string; url: string | null }>>`
      SELECT challenge_type AS game, question_id AS id, point, market, passed, guess, seen, note, checked_by, url
        FROM harness.home_item_checks
       WHERE question_id = ANY(${db.array(ids)}::uuid[])`;

    const checksByKey = new Map<string, Array<CheckRow & { url: string | null }>>();
    for (const { game, id, ...rest } of checks) {
      const k = `${game}|${id}`;
      checksByKey.set(k, [...(checksByKey.get(k) ?? []), rest]);
    }

    const reviewQueue = candidates.map((row) => {
      const itemChecks = checksByKey.get(`${row.game}|${row.id}`) ?? [];
      const states = statesOf(row.game, row.market, row, itemChecks);
      // L5: only display proof matching the current question fingerprint
      const currentSourceSeen = seenOf('a', row);
      const sourceRow = currentSourceSeen
        ? itemChecks.find((c) => c.point === 'a' && c.passed && c.seen === currentSourceSeen)
        : undefined;
      const failedPoints = states.filter((s) => s.state === 'failed');
      const gMeta = GAME_META[row.game];
      const cMeta = COUNTRY_META[row.market];
      const rel = relativeTime(new Date(row.created_at), now);
      const level = row.difficulty === 'easy' || row.difficulty === 'hard' ? row.difficulty : 'medium';

      let sourceHost = 'Local check record';
      if (sourceRow?.url) {
        try {
          sourceHost = new URL(sourceRow.url).hostname;
        } catch {
          sourceHost = 'Source page';
        }
      }

      return {
        id: row.id,
        country: row.market,
        game: row.game,
        gameName: gMeta.name,
        gameNameKa: gMeta.nameKa,
        level,
        where: gMeta.whereEn(cMeta?.name ?? row.market.toUpperCase()),
        whereKa: gMeta.whereKa(cMeta?.nameKa ?? row.market.toUpperCase()),
        madeBy: 'HQ local pipeline',
        madeAt: rel.en,
        madeAtKa: rel.ka,
        ...(failedPoints.length > 0 && {
          blockedReason: `Failed automatic check (${failedPoints.map((p) => p.point).join(', ')}): ${failedPoints.map((p) => p.note || 'failed').join('; ')}`,
          blockedReasonKa: `ავტომატური შემოწმება ჩავარდა (${failedPoints.map((p) => p.point).join(', ')})`,
        }),
        previewEn: buildPlayerPreview(row, 'en'),
        previewKa: buildPlayerPreview(row, 'ka'),
        proof: sourceRow
          ? {
              quote: sourceRow.note?.trim() || row.why,
              sourceTitle: sourceHost,
              sourceUrl: sourceRow.url ?? '',
            }
          : {
              quote: row.why,
              sourceTitle: 'Local tag (source check not done yet)',
              sourceUrl: '',
            },
        checks: states.map((s) => ({
          key: s.point,
          state: toDeskCheckState(s.state),
          detail: checkDetail(s.point, s.state, s.guess, s.note, s.by),
        })),
      };
    });

    return { selectedCountry, reviewTotal, reviewCountsByCountry, reviewedToday, reviewQueue };
  }, READ_MS);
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

async function loadOrdersAndCap(nightDay: string) {
  const [rows, capRows] = await Promise.all([
    sql<StoredOrderRow[]>`
      SELECT id, name, game, market, wanted, difficulty, topic, state, night_day::text AS night_day, editor_name, created_at
        FROM harness.local_desk_orders
       WHERE created_at > now() - interval '14 days'
       ORDER BY created_at DESC
       LIMIT 40`,
    sql<Array<{ game: string; market: string; total: number }>>`
      SELECT game, market, coalesce(sum(wanted), 0)::int AS total
        FROM harness.local_desk_orders
       WHERE night_day = ${nightDay}::date AND state <> 'cancelled'
       GROUP BY game, market`,
  ]);

  const usedTotalTonight = capRows.reduce((s, r) => s + r.total, 0);
  const usedByGameCountry: Record<string, number> = {};
  for (const r of capRows) usedByGameCountry[`${r.game}:${r.market}`] = r.total;

  return {
    orders: rows.map((r) => ({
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
      nightDay,
      maxTotal: MAX_ITEMS_PER_NIGHT,
      usedTotal: usedTotalTonight,
      remainingTotal: Math.max(0, MAX_ITEMS_PER_NIGHT - usedTotalTonight),
      maxPerGameCountry: MAX_ITEMS_PER_GAME_COUNTRY_NIGHT,
      usedByGameCountry,
    },
  };
}

function buildMadeBatches(lines: readonly HomeStockLine[], marketNames: ReadonlyMap<string, string>) {
  return lines
    .filter((l) => l.ready > 0 || l.open > 0 || l.failed > 0)
    .map((l) => {
      const gameKey: LocalDeskGameOrDay = l.game === 'grid-daily' ? 'ticTacToe' : (l.game as LocalDeskGame);
      const gMeta = GAME_META[gameKey];
      const cMeta = COUNTRY_META[l.market];
      const nameEn = cMeta?.name ?? marketNames.get(l.market) ?? l.market.toUpperCase();
      const nameKa = cMeta?.nameKa ?? nameEn;
      const isWholeDay = l.share === 'day';
      const status = l.on ? ('live' as const) : isWholeDay ? ('ready_off' as const) : ('waiting_checks' as const);

      const daysLabel = l.on
        ? `${l.days} days live`
        : isWholeDay
          ? `${l.ready} days built · switched off (0 live)`
          : `${l.ready} all checks passed · ${l.open} open${l.failed > 0 ? ` · ${l.failed} failed` : ''}`;
      const daysLabelKa = l.on
        ? `${l.days} დღე ლაივში`
        : isWholeDay
          ? `${l.ready} დღე აწყობილია · გამორთულია (0 ლაივში)`
          : `${l.ready} ყველა შემოწმება გავლილი · ${l.open} ღია${l.failed > 0 ? ` · ${l.failed} ჩავარდა` : ''}`;

      return {
        id: `batch-${l.market}-${gameKey}`,
        country: l.market,
        game: gameKey,
        gameName: gMeta?.name ?? l.name,
        gameNameKa: gMeta?.nameKa ?? l.name,
        title: `${nameEn} · ${gMeta?.name ?? l.name}`,
        titleKa: `${nameKa} · ${gMeta?.nameKa ?? l.name}`,
        status,
        ownerLive: l.on,
        waitingChecks: l.open,
        builtOff: !l.on && isWholeDay ? l.ready : 0,
        live: l.on ? l.days : 0,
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
  ready_at: string | null;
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
  /** Step 1: full truthful snapshot of stock, needs, checks a-g, single-country review queue, orders, and agent state. */
  async read(actorInput: LocalDeskActor | null | undefined, query: LocalDeskReadQuery = {}) {
    await assertEnabled();
    const actor = assertActor(actorInput);
    const now = Date.now();
    const today = releaseDay(new Date(now));
    const nightDay = georgiaDay(new Date(now));

    const [stock, markets, policyRows, reviewState, orderState] = await Promise.all([
      homeStock(today),
      marketsService.list(),
      sql<PolicyRow[]>`SELECT key, value FROM harness.policies WHERE key LIKE 'local_desk.%'`,
      loadReviewState(actor.id, query, now),
      loadOrdersAndCap(nightDay),
    ]);

    const policies = new Map(policyRows.map((r) => [r.key, r.value]));
    const agent = await loadAgent(policies);
    const marketNames = new Map(markets.map((m) => [m.code, m.name]));

    const codes = [...new Set([...COUNTRY_ORDER, ...stock.lines.map((l) => l.market)])];
    const countries = codes.map((code) => {
      const meta = COUNTRY_META[code] ?? {
        name: marketNames.get(code) ?? code.toUpperCase(),
        nameKa: marketNames.get(code) ?? code.toUpperCase(),
        flag: '🏳️',
        firstWave: false,
      };
      const mine = stock.lines.filter((l) => l.market === code);
      const ownerLive = mine.some((l) => l.on);
      const shortGames = mine.filter((l) => l.missingIfOpenPass.items > 0).length;
      return {
        code,
        name: meta.name,
        nameKa: meta.nameKa,
        flag: meta.flag,
        ownerLive,
        shortGames,
        firstWave: meta.firstWave,
        reviewCount: reviewState.reviewCountsByCountry[code] ?? 0,
      };
    });

    const needs = buildNeeds(stock.lines, marketNames, stock.floor);
    const madeBatches = buildMadeBatches(stock.lines, marketNames);

    const liveDays = stock.lines.filter((l) => l.on).reduce((sum, l) => sum + l.days, 0);
    // L4: report real stored future days (l.ready), not consecutive days capped at floor
    const builtSwitchedOffDays = stock.lines
      .filter((l) => !l.on && l.share === 'day')
      .reduce((sum, l) => sum + l.ready, 0);
    const waitingChecks = stock.lines
      .filter((l) => l.share === 'place')
      .reduce((sum, l) => sum + l.open, 0);
    const failedChecks = stock.lines
      .filter((l) => l.share === 'place')
      .reduce((sum, l) => sum + l.failed, 0);

    return {
      takenAt: new Date(now).toISOString(),
      targetDays: stock.floor,
      alarmDays: stock.alarm,
      selectedCountry: reviewState.selectedCountry,
      reviewTotal: reviewState.reviewTotal,
      reviewCountsByCountry: reviewState.reviewCountsByCountry,
      reviewedToday: reviewState.reviewedToday,
      agent,
      countries,
      needs,
      reviewQueue: reviewState.reviewQueue,
      orders: orderState.orders,
      nightlyCap: orderState.nightlyCap,
      madeSummary: {
        liveDays,
        builtSwitchedOffDays,
        waitingChecks,
        failedChecks,
      },
      madeBatches,
    };
  },

  /**
   * Step 2: Good / Change / Not good on a home item.
   * - B2: "fact_wrong" removes the item from all active local lists AND files a public.game_reports row if live.
   * - B3: Stores exact pre-images in harness.local_desk_decisions and returns immutable decisionId.
   * - B5: Uses country-scoped shelf `home:<market>` in harness.content_marks.
   */
  async review(itemId: string, body: LocalDeskReviewBody, actorInput: LocalDeskActor | null | undefined) {
    await assertEnabled();
    const actor = assertActor(actorInput);
    const mapped = mapReviewToMark(body);

    return withStatementTimeout(async (tx) => {
      const db = tx as unknown as Db;
      const [item] = await db<Array<HomeQuestion & { why: string; live_for_all: boolean }>>`
        SELECT q.id, q.difficulty, q.prompt, qp.payload, h.why,
               (q.status = 'published' AND q.visibility = 'public' AND q.ranked_eligible = true) AS live_for_all
          FROM daily_home_items h
          JOIN questions q ON q.id = h.question_id
          JOIN question_payloads qp ON qp.question_id = q.id
         WHERE h.challenge_type = ${body.game}
           AND h.market = ${body.market}
           AND h.question_id = ${itemId}::uuid
           AND h.out_at IS NULL`;
      if (!item) throw new NotFoundError('Item not found.');

      const checks = await db<CheckRow[]>`
        SELECT point, market, passed, guess, seen, note, checked_by
          FROM harness.home_item_checks
         WHERE challenge_type = ${body.game} AND question_id = ${itemId}::uuid`;
      const points = statesOf(body.game, body.market, item, checks);

      if (body.action === 'good' && points.some((p) => p.state === 'failed')) {
        throw new ValidationError('This item failed an automatic check and cannot be marked good.');
      }

      const shown = shownOf(item);
      const markGame = contentMarkGame(body.game);
      const markShelf = contentMarkShelf(body.market);

      // Snapshot previous mark for B3 undo
      const [prevMark] = await db<StoredMarkPreImage[]>`
        SELECT game, shelf, item_id, mark, reasons, note, title, lines, tags, made_by, member, member_id,
               marked_at::text AS marked_at, settled_by, settled_at::text AS settled_at
          FROM harness.content_marks
         WHERE game = ${markGame} AND shelf = ${markShelf} AND item_id = ${itemId} AND member_id = ${actor.id}`;

      await db`
        INSERT INTO harness.content_marks (game, shelf, item_id, mark, reasons, note, title, lines, tags, made_by, member, member_id)
        VALUES (
          ${markGame}, ${markShelf}, ${itemId}, ${mapped.mark}, ${mapped.reasons}::text[], ${mapped.note},
          ${shown.title.trim().slice(0, TITLE)}, ${db.json(shown.lines)}, ${[body.market, item.difficulty]}::text[],
          ${HOME_GAMES[body.game].name}, ${actor.name}, ${actor.id}
        )
        ON CONFLICT (game, shelf, item_id, member_id) DO UPDATE
          SET member = excluded.member, mark = excluded.mark, reasons = excluded.reasons, note = excluded.note,
              title = excluded.title, lines = excluded.lines, tags = excluded.tags, made_by = excluded.made_by,
              marked_at = now(), settled_by = NULL, settled_at = NULL`;

      let prevHomeItems: StoredHomeItemPreImage[] = [];
      let prevCheck: StoredCheckPreImage | null = null;
      let reportId: string | null = null;

      // B2 + B3: snapshot previous state before removing from all active local lists + reporting to normal check line
      if (mapped.hardStop) {
        prevHomeItems = await db<StoredHomeItemPreImage[]>`
          SELECT market, ready_at::text AS ready_at
            FROM daily_home_items
           WHERE challenge_type = ${body.game}
             AND question_id = ${itemId}::uuid
             AND out_at IS NULL
           FOR UPDATE`;

        await db`
          UPDATE daily_home_items
             SET out_at = now(), ready_at = NULL
           WHERE challenge_type = ${body.game}
             AND question_id = ${itemId}::uuid
             AND out_at IS NULL`;

        const seen = seenOf('b', item);
        if (seen) {
          const [existingCheck] = await db<StoredCheckPreImage[]>`
            SELECT challenge_type, question_id, point, market, passed, checked_by, guess, note, url, seen,
                   checked_at::text AS checked_at
              FROM harness.home_item_checks
             WHERE challenge_type = ${body.game} AND question_id = ${itemId}::uuid AND point = 'b' AND market = ''
             FOR UPDATE`;
          prevCheck = existingCheck ?? null;

          await db`
            INSERT INTO harness.home_item_checks (challenge_type, question_id, point, market, passed, checked_by, guess, note, seen)
            VALUES (${body.game}, ${itemId}::uuid, 'b', '', false, ${`person:${actor.id}`.slice(0, 80)}, false, ${mapped.note.slice(0, 600)}, ${seen})
            ON CONFLICT (question_id, challenge_type, point, market) DO UPDATE
              SET passed = false, checked_by = excluded.checked_by, guess = false, note = excluded.note, url = NULL, seen = excluded.seen, checked_at = now()`;
        }
      }

      // Insert decision row first so we have an immutable decisionId (also used as source_ref for game_reports)
      const [decision] = await db<Array<{ id: string }>>`
        INSERT INTO harness.local_desk_decisions (
          editor_id, editor_name, game, market, question_id, action, reason, note,
          prev_mark, prev_home_items, prev_check
        )
        VALUES (
          ${actor.id}::uuid, ${actor.name}, ${body.game}, ${body.market}, ${itemId}::uuid,
          ${body.action}, ${body.reason ?? null}, ${mapped.note},
          ${prevMark ? db.json(prevMark as never) : null},
          ${db.json(prevHomeItems as never)},
          ${prevCheck ? db.json(prevCheck as never) : null}
        )
        RETURNING id`;
      const decisionId = decision!.id;

      // B2: if live for everybody, send a report to the normal player-reports check line with who and why
      if (mapped.hardStop && item.live_for_all) {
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

      const eventMsg = mapped.hardStop
        ? `${actor.name} removed ${body.game} item ${itemId} from local lists (${body.market})${reportId ? ' and reported to check line' : ''}: fact marked wrong`
        : `${actor.name} marked ${body.game} item ${itemId} (${body.market}) as ${body.action}${mapped.note ? `: ${mapped.note}` : ''}`;
      await db`INSERT INTO harness.events (type, level, message) VALUES ('steering', 'info', ${eventMsg.slice(0, 1000)})`.catch(() => undefined);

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
  },

  /**
   * B3 Undo: identifies exact decision by immutable (decisionId, editorId), restores exact previous mark,
   * previous point-b check (without destroying an earlier second-reader check!), and ONLY the local markets
   * withdrawn by this decision. Also removes the unread game_reports row if not yet picked up.
   */
  async undoDecision(decisionId: string, actorInput: LocalDeskActor | null | undefined) {
    await assertEnabled();
    const actor = assertActor(actorInput);

    const out = await withStatementTimeout(async (tx) => {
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
          report_id: string | null;
          undone_at: Date | null;
        }>
      >`
        SELECT id, editor_id, game, market, question_id, action, reason,
               prev_mark, prev_home_items, prev_check, report_id, undone_at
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

      // 1. Restore or remove content_marks row for this (game, shelf, item, editor)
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

      // 2. Restore exact previous point-b check (or remove only this editor's person:<id> check)
      const wasHardStop = dec.action === 'not_good' && dec.reason === 'fact_wrong';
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

        // 3. Restore ONLY the exact markets this decision withdrew (never touching independently withdrawn markets!)
        const marketsToRestore = Array.isArray(dec.prev_home_items) ? dec.prev_home_items : [];
        for (const h of marketsToRestore) {
          await db`
            UPDATE daily_home_items
               SET out_at = NULL,
                   ready_at = ${h.ready_at ? db`${h.ready_at}::timestamptz` : db`NULL`}
             WHERE challenge_type = ${dec.game}
               AND market = ${h.market}
               AND question_id = ${dec.question_id}::uuid`;
        }

        // 4. Remove unread game_reports row filed by this decision (if not yet consumed by nightly reader)
        if (dec.report_id) {
          await db`
            DELETE FROM public.game_reports
             WHERE id = ${dec.report_id}::uuid AND read_at IS NULL`;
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
        undone: true,
        restoredMarkets: wasHardStop ? (dec.prev_home_items ?? []).map((h) => h.market) : [],
        wasHardStop,
      };
    }, READ_MS);

    if (out.wasHardStop) {
      await homeChecks.settle([out.itemId]);
    }
    return out;
  },

  /**
   * Step 3: "Make these" order creation with strict nightly caps (5 per game+country, 20 total/night).
   * Refuses games without an HQ maker (Missing XI, Tic Tac Toe) honestly.
   */
  async createOrder(body: LocalDeskCreateOrderBody, actorInput: LocalDeskActor | null | undefined) {
    await assertEnabled();
    const actor = assertActor(actorInput);

    if (!(ORDERABLE_GAMES as readonly string[]).includes(body.game)) {
      const meta = GAME_META[body.game];
      throw new ValidationError(meta?.makerNote ?? `${body.game} cannot be started from HQ yet.`);
    }
    const game = body.game as OrderableGame;
    const nightDay = georgiaDay();
    const cMeta = COUNTRY_META[body.market];
    const gMeta = GAME_META[game];
    const orderName = body.name?.trim() || `${cMeta?.name ?? body.market.toUpperCase()} · ${body.count} ${gMeta.unit}`;

    return withStatementTimeout(async (tx) => {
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

      // Orders stay queued in harness.local_desk_orders (brief_id stays null until Step 5 connects Tato's seat)
      // so nothing spends a global HQ AI seat or publishes into live games prematurely.
      const briefId: string | null = null;

      const [order] = await db<StoredOrderRow[]>`
        INSERT INTO harness.local_desk_orders (
          name, game, market, wanted, difficulty, topic, state, night_day, brief_id, editor_id, editor_name
        )
        VALUES (
          ${orderName.slice(0, 160)}, ${game}, ${body.market}, ${body.count}, ${body.difficulty},
          ${body.topic.slice(0, 500)}, 'queued', ${nightDay}::date, ${briefId}, ${actor.id}::uuid, ${actor.name}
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
        briefId,
        by: row.editor_name,
        createdAt: row.created_at.toISOString(),
      };
    }, READ_MS);
  },

  /** Step 3: cancels a queued/running Local Desk order (and cancels its linked brief if queued). */
  async cancelOrder(orderId: string, actorInput: LocalDeskActor | null | undefined) {
    await assertEnabled();
    const actor = assertActor(actorInput);

    return withStatementTimeout(async (tx) => {
      const db = tx as unknown as Db;
      await db`SELECT pg_advisory_xact_lock(hashtext(${ORDER_LOCK}))`;

      const [existing] = await db<Array<{ id: string; state: string; brief_id: string | null; editor_id: string }>>`
        SELECT id, state, brief_id, editor_id FROM harness.local_desk_orders WHERE id = ${orderId}::uuid FOR UPDATE`;
      if (!existing) throw new NotFoundError('Order not found.');
      if (actor.role !== 'admin' && existing.editor_id !== actor.id) {
        throw new AuthorizationError('You can only cancel your own orders.');
      }
      if (existing.state === 'cancelled') return { id: orderId, state: 'cancelled' as const };
      if (existing.state === 'done') throw new ValidationError('Completed orders cannot be cancelled.');

      await db`
        UPDATE harness.local_desk_orders
           SET state = 'cancelled', cancelled_at = now()
         WHERE id = ${orderId}::uuid`;

      if (existing.brief_id) {
        await db`
          UPDATE harness.briefs
             SET status = 'cancelled'
           WHERE id = ${existing.brief_id}::uuid AND status = 'queued'`;
      }

      return { id: orderId, state: 'cancelled' as const };
    }, READ_MS);
  },

  /**
   * Step 4: "My own idea" — waits for a connected AI seat (`local_desk.agent_seat`).
   * Without a connected seat, makes NO AI call and returns `seatConnected: false` with
   * "Your agent has no AI account yet".
   */
  async createIdea(body: LocalDeskCreateIdeaBody, actorInput: LocalDeskActor | null | undefined) {
    await assertEnabled();
    const actor = assertActor(actorInput);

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

    const rawPlan = await registeredIdeaPlanner({
      prompt: body.prompt,
      country: body.country,
      seatId,
    });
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

  /** Step 4: turns a planned idea into a real nightly order (respecting the 5/20 nightly caps). */
  async confirmIdea(ideaId: string, actorInput: LocalDeskActor | null | undefined) {
    await assertEnabled();
    const actor = assertActor(actorInput);

    const [idea] = await sql<Array<{ id: string; editor_id: string; prompt: string; status: string; plan: LocalDeskIdeaPlan | null }>>`
      SELECT id, editor_id, prompt, status, plan FROM harness.local_desk_ideas WHERE id = ${ideaId}::uuid`;
    if (!idea) throw new NotFoundError('Idea not found.');
    if (actor.role !== 'admin' && idea.editor_id !== actor.id) {
      throw new AuthorizationError('You can only confirm your own ideas.');
    }
    if (idea.status !== 'planned' || !idea.plan) {
      throw new ValidationError('This idea does not have an AI plan ready to order yet.');
    }

    const plan = localDeskIdeaPlanSchema.parse(idea.plan);
    const order = await this.createOrder(
      {
        game: plan.game,
        market: plan.country,
        count: plan.count,
        difficulty: plan.difficulty,
        topic: idea.prompt,
      },
      actor,
    );

    await sql`
      UPDATE harness.local_desk_ideas
         SET status = 'ordered', order_id = ${order.id}::uuid
       WHERE id = ${ideaId}::uuid`;

    return { ideaId, status: 'ordered' as const, order };
  },

  async cancelIdea(ideaId: string, actorInput: LocalDeskActor | null | undefined) {
    await assertEnabled();
    const actor = assertActor(actorInput);

    const [idea] = await sql<Array<{ id: string; editor_id: string }>>`
      SELECT id, editor_id FROM harness.local_desk_ideas WHERE id = ${ideaId}::uuid`;
    if (!idea) throw new NotFoundError('Idea not found.');
    if (actor.role !== 'admin' && idea.editor_id !== actor.id) {
      throw new AuthorizationError('You can only cancel your own ideas.');
    }

    await sql`UPDATE harness.local_desk_ideas SET status = 'cancelled' WHERE id = ${ideaId}::uuid`;
    return { ideaId, status: 'cancelled' as const };
  },
};
