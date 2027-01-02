import { AuthorizationError, ConflictError, NotFoundError, ValidationError } from '../../core/errors.js';
import { refill } from './harness.refill.js';
import { logger } from '../../core/logger.js';
import { countryBoards } from './harness.country-boards.js';
import { sql, withStatementTimeout } from '../../db/index.js';
import { LOCAL_DAILIES } from '../daily-challenges/local-questions.js';
import { boundedAll } from '../hq/hq.concurrency.js';
import { homeChecks, type Held, type ReadBefore } from './harness.home-checks.js';
import { HOME_GAMES, type Point } from './harness.home-checks.rules.js';
import { deskOrders, mayOrder } from './harness.local-desk-orders.js';
import { TITLE } from './harness.marks.js';
import {
  COUNTRY_META,
  GAME_META,
  MAX_ITEMS_PER_GAME_COUNTRY_NIGHT,
  contentMarkGame,
  contentMarkShelf,
  mapReviewToMark,
  reportTargetForGame,
  type LocalDeskConfirmIdeaBody,
  type LocalDeskCreateOrderBody,
  type LocalDeskDeclineIdeaBody,
  type LocalDeskGame,
  type LocalDeskGameOrDay,
  type LocalDeskNeed,
  type LocalDeskReadQuery,
  type LocalDeskBringBackBody,
  type LocalDeskReadItBody,
  type LocalDeskReviewBody,
  type PlayerPreviewText,
  inOrder,
  placeIn,
  type Listed,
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
/** The `reason` of a decision that is no word about the question's use, but a check: its changed text was read and is right. */
const READ_IT = 'read_it';
const DEFAULT_FLOOR = 30;
const DEFAULT_ALARM = 10;
const HARD_EVERY = 3;
const COUNTRY_ORDER = ['ge', 'tr', 'es', 'it', 'uk', 'fr', 'de', 'br'] as const;

export interface LocalDeskActor {
  id: string;
  name: string;
  isAdmin: boolean;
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

/** Whether a word (m) is about the text its card (c) shows now. A "good" from before that was written down says nothing. (harness.local_item_open reads them so too.) */
const stillSaid = () => sql`(CASE WHEN m.mark = 'bad' AND m.settled_at IS NOT NULL THEN false WHEN m.text_seen IS NULL THEN m.mark <> 'good' ELSE m.text_seen = c.text_hash END)`;
/** Whether a "no" or a wish for a change stands against a card (c), whoever said it and of whatever text: it is closed until somebody brings it back. (harness.local_item_open_at reads it so too.) */
/** A moment as text that sorts as time does, to the last digit. */
const instant = (at: ReturnType<typeof sql>) => sql`to_char(${at} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')`;
/** Where a card (`c`) came in: before the others when it was put there by hand (`sort_order`, written once), else in time. */
const cameIn = () => sql`lpad((c.sort_order::bigint + 5000000000)::text, 10, '0') || '.' || ${instant(sql`c.created_at`)}`;

const refused = () => sql`EXISTS (SELECT 1 FROM harness.content_marks m WHERE m.game = 'local-' || c.challenge_type AND m.shelf = 'home:' || c.market AND m.item_id = c.question_id::text AND m.mark = 'bad' AND m.settled_at IS NULL)`;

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
  text_hash: string;
  order_id?: string | null;
  order_topic?: string | null;
  order_by?: string | null;
  /** Its level in this country, where that is another one than everybody's (harness.home_levels). */
  home_level?: { level: 'easy' | 'medium' | 'hard'; guess: boolean; why: string } | null;
}

interface LiveRow {
  game: LocalDeskGame; id: string; failed: boolean; live: boolean;
  /** Where it came in, when this editor called the text it has now fine, and when the last word against it was said: in one time zone, so that they sort as they stand. */
  made: string; seen: string | null; refused: string | null;
  /** All that stands against it, the last one first. `at`: as the database writes it, so that it can be said back. `since`: the text was changed after it. */
  against: Array<{ id: string; by: string; at: string; note: string; change: boolean; since: boolean }> | null;
}
/**
 * Pure. The questions of a country as they stand for one editor. `unseen`: players may get them and this editor has not looked at
 * them; `seen`: has, the longest ago first; `out`: somebody said no or wished for a change; `held`: a check or a doubt keeps them
 * back. Where a person has to say yes first (`byChecks` false) all that is live is one list. The games are counted without the choice of one.
 */
export function liveOf(rows: readonly LiveRow[], byChecks: boolean, game?: LocalDeskGame) {
  const open = rows.filter((r) => r.live);
  const unseen = byChecks ? open.filter((r) => !r.seen) : [];
  const seen = byChecks ? open.filter((r) => r.seen) : open;
  const out = rows.filter((r) => r.against);
  const held = byChecks ? rows.filter((r) => !r.live && !r.failed && !r.against) : [];
  const count = (list: readonly LiveRow[]) => list.reduce<Partial<Record<LocalDeskGame, number>>>((n, r) => ({ ...n, [r.game]: (n[r.game] ?? 0) + 1 }), {});
  const chosen = (list: readonly LiveRow[]) => (game ? list.filter((r) => r.game === game) : list);
  const sorted = (list: readonly LiveRow[], when: 'made' | 'seen' | 'refused') => inOrder(chosen(list).map((r) => ({ ...r, key: `${r[when]}~${r.id}` })), when === 'refused');
  return { unseen: sorted(unseen, 'made'), seen: sorted(seen, byChecks ? 'seen' : 'made'), out: sorted(out, 'refused'), against: new Map(out.map((r) => [r.id, r.against])), byGame: { open: count(unseen), seen: count(seen), out: count(out), held: count(held) }, held: sorted(held, 'made') };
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
  /** harness.home-days.ts: for somebody who plays every day. Null: not counted, or nobody gets these. */
  days_left?: number | null;
  days_players?: number | null;
  low_since?: Date | null;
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
  if (typeof s.days_left === 'number') {
    const there = Math.min(floor, s.days_left) * s.places;
    return { wanted, there, missing: wanted - there };
  }
  const hardCap = Math.floor(floor / HARD_EVERY) * s.places;
  const hardUsed = Math.min(s.items_hard, hardCap);
  const there = s.items_soft + hardUsed;
  return { wanted, there, missing: Math.max(0, wanted - there) };
}

interface DeskMadeRow { market: string; game: LocalDeskGame; soft: number; hard: number; ready: number; open: number; failed: number }
/** Pure. Questions of the desk's own shelf, ordered or made by hand, count as stock too; they are not in the counters, which are of the question bank. */
export function withDeskMade(summaries: readonly StoredSummaryRow[], made: readonly DeskMadeRow[]): StoredSummaryRow[] {
  const known = new Set(summaries.map((s) => `${s.market}:${s.game}`));
  const empty = { places: 1, items_total: 0, items_ready: 0, items_open: 0, items_failed: 0, items_soft: 0, items_hard: 0, days_consecutive: 0, days_stored: 0, owner_live: false };
  return [...summaries, ...made.filter((m) => !known.has(`${m.market}:${m.game}`)).map((m) => ({ market: m.market, game: m.game, ...empty }))].map((s) => {
    const m = made.find((x) => x.market === s.market && x.game === s.game);
    return m ? { ...s, items_total: s.items_total + m.ready + m.open + m.failed, items_ready: s.items_ready + m.ready, items_open: s.items_open + m.open, items_failed: s.items_failed + m.failed, items_soft: s.items_soft + m.soft, items_hard: s.items_hard + m.hard } : s;
  });
}

function buildNeedsFromSummaries(summaries: readonly StoredSummaryRow[], floor: number, makers: readonly string[]): LocalDeskNeed[] {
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
        : typeof s.days_left === 'number'
          ? `${gMeta.name} in ${cMeta.name} lasts ${s.days_left} more ${s.days_left === 1 ? 'day' : 'days'} for somebody who plays every day. It should last ${floor}.`
          : `${cMeta.name} has ${have} ${have === 1 ? gMeta.unit.replace(/s$/, '') : gMeta.unit} in ${gMeta.name}, ${target} are needed for ${floor} days.`;
      const whyKa = s.game === 'ticTacToe'
        ? `${cMeta.nameKa}-ს ხვალიდან ${s.days_consecutive} უწყვეტი დღე აქვს (${s.days_stored} აწყობილი) — საჭიროა ${missing}.`
        : typeof s.days_left === 'number'
          ? `${gMeta.nameKa}, ${cMeta.nameKa}: ვინც ყოველდღე თამაშობს, მას კიდევ ${s.days_left} დღე ეყოფა. საჭიროა ${floor}.`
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
    makerAvailable: makers.includes(s.game),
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
  /** The text it was said of. Null: from before that was written down. */
  text_seen?: string | null;
}

interface StoredHomeItemPreImage {
  market: string;
  difficulty: 'easy' | 'medium' | 'hard';
  ready_at: string | null;
  all_passed: boolean;
  has_failed: boolean;
  /** Made for an order or by hand: it has no row among the home items and is not in the counters. */
  ordered?: boolean;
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
  /** What waits for a yes of this editor: the new ideas, and the questions of the countries whose gate waits for a person. */
  async waiting(actor: LocalDeskActor): Promise<number> {
    const ordered = await mayOrder(actor);
    const [row] = await sql<Array<{ n: number }>>`
      SELECT ${ordered ? sql`(SELECT count(*) FROM harness.local_desk_ideas WHERE status = 'new')` : sql`0`}::int + count(*)::int AS n
        FROM harness.local_desk_cards c WHERE c.out_at IS NULL AND NOT c.has_failed ${ordered ? sql`` : sql`AND c.order_id IS NULL`}
         AND NOT ${refused()} AND NOT EXISTS (SELECT 1 FROM harness.policies p WHERE p.key = 'local_desk.gate.' || c.market AND p.value = '"spot_check"'::jsonb)
         AND NOT EXISTS (SELECT 1 FROM harness.content_marks m WHERE m.game = 'local-' || c.challenge_type AND m.shelf = 'home:' || c.market AND m.item_id = c.question_id::text AND m.member_id = ${actor.id} AND ${stillSaid()})`;
    return row!.n;
  },

  /**
   * Decision 4: reads prepared tables (a page of 20 cards, the counters, the switches, the orders), and asks the gate for each
   * question of the ONE country on screen (0.3 s for the largest). Nothing is worked out on the game server.
   */
  async read(actorInput: LocalDeskActor | null | undefined, query: Partial<LocalDeskReadQuery> = {}) {
    await assertEnabled();
    const actor = assertActor(actorInput);
    const now = Date.now();
    const todayGe = georgiaDay(new Date(now));

    // Cards made for an order are only for whom orders are open; the ones made by hand have no order and are for every editor.
    const ordered = await mayOrder(actor);
    const shown = ordered ? sql`` : sql`AND c.order_id IS NULL`;
    const [policyRows, stored, countRows, todayRow, desk, made] = await boundedAll([
      () => sql<PolicyRow[]>`
        SELECT key, value FROM harness.policies
         WHERE key LIKE 'local_desk.%' OR key LIKE 'local-content.%'`,
      () => sql<StoredSummaryRow[]>`
        SELECT market, game, places, items_total, items_ready, items_open, items_failed,
               items_soft, items_hard, days_consecutive, days_stored, owner_live, days_left, days_players, low_since
          FROM harness.local_desk_summaries`,
      () => sql<Array<{ market: string; open_n: number; failed_n: number }>>`
        SELECT c.market,
               count(*) FILTER (WHERE NOT c.has_failed AND NOT ${refused()})::int AS open_n,
               count(*) FILTER (WHERE c.has_failed)::int AS failed_n
          FROM harness.local_desk_cards c
         WHERE c.out_at IS NULL ${shown}
           ${query.game ? sql`AND c.challenge_type = ${query.game}` : sql``}
           AND NOT EXISTS (
             SELECT 1 FROM harness.content_marks m
              WHERE m.game = 'local-' || c.challenge_type
                AND m.shelf = 'home:' || c.market
                AND m.item_id = c.question_id::text
                AND m.member_id = ${actor.id} AND ${stillSaid()}
           )
         GROUP BY c.market`,
      () => sql<Array<{ n: number }>>`
        SELECT count(*)::int AS n
          FROM harness.local_desk_decisions
         WHERE editor_id = ${actor.id}::uuid
           AND undone_at IS NULL
           AND (created_at AT TIME ZONE 'Asia/Tbilisi')::date = ${todayGe}::date`,
      () => deskOrders.read(actor),
      () => sql<DeskMadeRow[]>`
        SELECT market, challenge_type AS game, count(*) FILTER (WHERE NOT has_failed AND difficulty <> 'hard')::int AS soft, count(*) FILTER (WHERE NOT has_failed AND difficulty = 'hard')::int AS hard,
               count(*) FILTER (WHERE all_passed)::int AS ready, count(*) FILTER (WHERE NOT all_passed AND NOT has_failed)::int AS open, count(*) FILTER (WHERE has_failed)::int AS failed
          FROM harness.local_desk_cards WHERE out_at IS NULL AND (by_hand OR (order_id IS NOT NULL AND ${ordered})) GROUP BY 1, 2`,
    ]);

    const summaries = withDeskMade(stored, made);
    const policies = new Map(policyRows.map((r) => [r.key, r.value]));
    const floor = typeof policies.get('local-content.floor') === 'number'
      ? Math.floor(policies.get('local-content.floor') as number)
      : DEFAULT_FLOOR;
    const alarm = typeof policies.get('local-content.alarm') === 'number'
      ? Math.floor(policies.get('local-content.alarm') as number)
      : DEFAULT_ALARM;

    const placesOn = Object.values(LOCAL_DAILIES).some((g) => Number(policies.get(`local-content.places.${g}`) ?? 0) > 0);
    const isOn = (code: string) => placesOn && policies.get('local-content.on') === true && policies.get(`local-content.market.${code}.on`) === true;
    // As harness.local_gate reads it. On 'spot_check' the checks alone open a question, so none of them waits for a person.
    const gateOf = (code: string) => (policies.get(`local_desk.gate.${code}`) === 'spot_check' ? ('spot_check' as const) : ('wait_for_good' as const));

    const knownMarkets = summaries.map((s) => s.market);
    // What waits for a person's yes. On 'spot_check' nothing does: what is new there is said of the country on screen alone (below),
    // because the gate is asked question by question.
    const openCountsByCountry = buildReviewCountsMap(
      knownMarkets,
      countRows.map((r) => ({ market: r.market, n: gateOf(r.market) === 'spot_check' ? 0 : r.open_n })),
    );
    const failedCountsByCountry = buildReviewCountsMap(
      knownMarkets,
      countRows.map((r) => ({ market: r.market, n: r.failed_n })),
    );
    const reviewedToday = todayRow[0]?.n ?? 0;

    const selectedCountry = query.country
      ?? COUNTRY_ORDER.find((c) => (openCountsByCountry[c] ?? 0) > 0)
      ?? COUNTRY_ORDER.find((c) => gateOf(c) === 'spot_check')
      ?? Object.keys(openCountsByCountry).sort()[0]
      ?? 'ge';
    const gate = gateOf(selectedCountry);
    const byChecks = gate === 'spot_check';
    const filter = query.filter ?? 'open';
    // Whoever may open this page sees all that players may get, and may take it out: also what was made for an order they could not give.
    const live = liveOf(await sql<LiveRow[]>`
      SELECT c.challenge_type AS game, c.question_id AS id, c.has_failed AS failed, CASE WHEN c.has_failed THEN false ELSE harness.local_item_open(c.challenge_type, c.market, c.question_id) END AS live, ${cameIn()} AS made, ${instant(sql`mine.at`)} AS seen, ${instant(sql`no.at`)} AS refused, no.said AS against
        FROM harness.local_desk_cards c LEFT JOIN LATERAL (
          SELECT m.marked_at AS at FROM harness.content_marks m
           WHERE m.game = 'local-' || c.challenge_type AND m.shelf = 'home:' || c.market AND m.item_id = c.question_id::text AND m.member_id = ${actor.id} AND m.mark = 'good' AND m.text_seen = c.text_hash) mine ON true
        LEFT JOIN LATERAL (
          SELECT jsonb_agg(jsonb_build_object('id', m.id, 'by', m.member, 'at', m.marked_at::text, 'note', m.note, 'change', m.reasons = '{unclear}' AND m.note LIKE 'change:%', 'since', m.text_seen IS DISTINCT FROM c.text_hash) ORDER BY m.marked_at DESC, m.id) AS said, max(m.marked_at) AS at FROM harness.content_marks m
           WHERE m.game = 'local-' || c.challenge_type AND m.shelf = 'home:' || c.market AND m.item_id = c.question_id::text AND m.mark = 'bad' AND m.settled_at IS NULL) no ON true
       WHERE c.market = ${selectedCountry} AND c.out_at IS NULL`, byChecks, query.game);
    const known = filter === 'seen' || filter === 'out' || filter === 'held' ? live[filter] : filter === 'open' && byChecks ? live.unseen : null;
    if (byChecks) openCountsByCountry[selectedCountry] = live.unseen.length;
    const openTotal = openCountsByCountry[selectedCountry] ?? 0;
    const page = known ?? inOrder(await sql<Listed[]>`
      SELECT c.question_id AS id, ${cameIn()} || '~' || c.question_id AS key FROM harness.local_desk_cards c
       WHERE c.market = ${selectedCountry} AND c.out_at IS NULL ${shown}
           ${filter === 'open' ? sql`AND NOT c.has_failed AND NOT ${refused()}` : filter === 'failed' ? sql`AND c.has_failed` : sql``}
           ${query.game ? sql`AND c.challenge_type = ${query.game}` : sql``}
           AND NOT EXISTS (
             SELECT 1 FROM harness.content_marks m
              WHERE m.game = 'local-' || c.challenge_type
                AND m.shelf = 'home:' || c.market
                AND m.item_id = c.question_id::text
                AND m.member_id = ${actor.id} AND ${stillSaid()}
           )`);
    const reviewTotal = page.length;
    const reviewCountsByCountry = buildReviewCountsMap(knownMarkets, countRows.map((r) => ({
      market: r.market,
      n: filter === 'failed' ? r.failed_n : (openCountsByCountry[r.market] ?? 0) + (filter === 'all' ? r.failed_n : 0),
    })));
    reviewCountsByCountry[selectedCountry] = reviewTotal;
    // The twenty around the one that is looked at.
    const place = placeIn(page, query, filter === 'out');
    const from = Math.floor(place.index / REVIEW_PAGE_SIZE) * REVIEW_PAGE_SIZE;
    const shownIds = page.slice(from, from + REVIEW_PAGE_SIZE);
    const keys = new Map(shownIds.map((x) => [x.id, x.key]));
    const failedTotal = failedCountsByCountry[selectedCountry] ?? 0;

    // Fetch ONLY one page of 20 pre-built cards + agent row (if seat connected)
    const [cards, agent, gameRows] = await boundedAll([
      () => sql<StoredCardRow[]>`
        SELECT c.challenge_type, c.market, c.question_id, c.difficulty, c.all_passed, c.has_failed,
               c.blocked_reason, c.blocked_reason_ka, c.preview_en, c.preview_ka, c.proof, c.checks,
               c.live_for_all, c.out_at, c.created_at, c.text_hash, c.order_id, o.topic AS order_topic, o.editor_name AS order_by, to_jsonb(l) AS home_level
          FROM harness.local_desk_cards c LEFT JOIN harness.local_desk_orders o ON o.id = c.order_id
          LEFT JOIN LATERAL (SELECT h.level, h.guess, h.why FROM harness.home_levels h WHERE h.market = c.market AND h.challenge_type = c.challenge_type AND h.question_id = c.question_id) l ON true
         WHERE c.market = ${selectedCountry} AND c.out_at IS NULL AND c.question_id = ANY(${sql.array(shownIds.map((x) => x.id))}::uuid[])
         ORDER BY array_position(${sql.array(shownIds.map((x) => x.id))}::uuid[], c.question_id)`,
      () => loadAgent(policies),
      () => sql<Array<{ game: string; open_n: number; failed_n: number }>>`
        SELECT c.challenge_type AS game, count(*) FILTER (WHERE NOT c.has_failed AND NOT ${refused()})::int AS open_n, count(*) FILTER (WHERE c.has_failed)::int AS failed_n
          FROM harness.local_desk_cards c
         WHERE c.market = ${selectedCountry} AND c.out_at IS NULL ${shown}
           AND NOT EXISTS (
             SELECT 1 FROM harness.content_marks m
              WHERE m.game = 'local-' || c.challenge_type
                AND m.shelf = 'home:' || c.market
                AND m.item_id = c.question_id::text
                AND m.member_id = ${actor.id} AND ${stillSaid()}
           )
         GROUP BY 1`,
    ]);

    const { against } = live;
    const held = filter === 'held' ? await homeChecks.held(selectedCountry, cards.map((c) => ({ game: c.challenge_type, id: c.question_id }))) : null;
    const reviewQueue = cards.map((card) => {
      const gMeta = GAME_META[card.challenge_type];
      const cMeta = COUNTRY_META[card.market];
      const rel = relativeTime(new Date(card.created_at), now);
      return {
        id: card.question_id,
        key: keys.get(card.question_id)!,
        country: card.market,
        game: card.challenge_type,
        gameName: gMeta.name,
        gameNameKa: gMeta.nameKa,
        level: card.home_level?.level ?? card.difficulty,
        /** Why it has a level of its own in this country, and the one it has everywhere else. */
        ...(card.home_level ? { levelHere: { guess: card.home_level.guess, why: card.home_level.why, elsewhere: card.difficulty } } : {}),
        where: gMeta.whereEn(cMeta?.name ?? card.market.toUpperCase()),
        whereKa: gMeta.whereKa(cMeta?.nameKa ?? card.market.toUpperCase()),
        madeBy: 'HQ local pipeline',
        ...(card.order_id ? { order: { by: card.order_by ?? '', topic: card.order_topic ?? '' } } : {}),
        madeAt: rel.en,
        madeAtKa: rel.ka,
        ...(card.blocked_reason ? { blockedReason: card.blocked_reason } : {}),
        ...(card.blocked_reason_ka ? { blockedReasonKa: card.blocked_reason_ka } : {}),
        previewEn: card.preview_en,
        previewKa: card.preview_ka,
        proof: card.proof,
        checks: card.checks,
        /** Which text this is: goes back with the press. */
        textHash: card.text_hash,
        ...(against.has(card.question_id) ? { against: against.get(card.question_id)! } : {}),
        ...(held ? { held: held.get(card.question_id) ?? { why: 'unfinished', said: [] } satisfies Held } : {}),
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
        ownerLive: isOn(code) || mine.some((s) => s.owner_live),
        gate: gateOf(code),
        shortGames: mine.filter((s) => shortageFromSummary(s, floor).missing > 0).length,
        firstWave: meta.firstWave,
        reviewCount: reviewCountsByCountry[code] ?? 0,
      };
    });

    const needs = buildNeedsFromSummaries(summaries, floor, desk.makers);
    const madeBatches = buildMadeBatchesFromSummaries(summaries);
    const refilled = await refill.shown();
    const daysLeft = summaries.flatMap((s) => (typeof s.days_left === 'number' && s.game !== 'ticTacToe'
      ? [{ country: s.market, game: s.game, gameName: GAME_META[s.game].name, gameNameKa: GAME_META[s.game].nameKa, days: s.days_left, players: s.days_players ?? 0, low: Boolean(s.low_since) }] : []));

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

    return {
      takenAt: new Date(now).toISOString(),
      targetDays: floor,
      alarmDays: alarm,
      selectedCountry,
      selectedGame: query.game ?? null,
      /** `canOrder`: orders are open. `makers`: the games something that runs now can make. */
      ...desk,
      /** Whether a wrong fact in a question everybody gets is reported. */
      reportsLive: policies.get('local_desk.report_live') === true,
      gate,
      /** `total`: what players may get. On 'spot_check' also how much of it this editor has looked at, and how many a check or a doubt holds back. `out`: taken out, or waiting for a change somebody wished for. */
      live: { total: live.unseen.length + live.seen.length, seen: live.seen.length, out: live.out.length, held: live.held.length },
      openCountsByGame: known ? live.byGame[filter as 'open' | 'seen' | 'out' | 'held'] : Object.fromEntries(gameRows.map((g) => [g.game, g.open_n])),
      failedCountsByGame: Object.fromEntries(gameRows.map((g) => [g.game, g.failed_n])),
      filter,
      pageSize: REVIEW_PAGE_SIZE,
      reviewTotal,
      openTotal,
      failedTotal,
      /** The place in the list of the first card here, which of them is looked at, and whether the one to find is not in this list. */
      from,
      index: Math.max(0, Math.min(shownIds.slice(0, place.index - from).filter((x) => reviewQueue.some((q) => q.id === x.id)).length, reviewQueue.length - 1)),
      missing: place.missing,
      hasMore: reviewTotal > from + reviewQueue.length,
      reviewCountsByCountry,
      openCountsByCountry,
      failedCountsByCountry,
      reviewedToday,
      // Whose AI account the helper runs on, and how much of it is used, is for admins.
      ...(actor.isAdmin ? { agent } : {}),
      countries,
      needs,
      /** How long each game's own questions last in each country that is on, for somebody who plays every day. At most `targetDays` are counted. */
      daysLeft,
      /** What HQ orders by itself when a number falls under `targetDays`: of the last 30 days, by game and country. */
      refill: refilled,
      /** How long each country's own Tic Tac Toe boards last, and what became of the last set HQ ordered by itself. */
      boardStock: await countryBoards.shown(),
      reviewQueue,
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
               live_for_all, out_at, created_at, text_hash, order_id
          FROM harness.local_desk_cards
         WHERE market = ${body.market}
           AND challenge_type = ${body.game}
           AND question_id = ${itemId}::uuid
           AND out_at IS NULL
         FOR UPDATE`;
      // What was made for an order is for whom orders are open. But what players may get, everybody here may take out.
      const [now] = await db<Array<{ live: boolean; gate: string }>>`SELECT harness.local_item_open(${body.game}, ${body.market}, ${itemId}::uuid) AS live, harness.local_gate(${body.market}) AS gate`;
      if (!card || (card.order_id && !now!.live && !(await mayOrder(actor, db)))) throw new NotFoundError('Item not found.');
      // An approval is for a text somebody has seen, and a page from before does not say which it showed.
      if (body.action === 'good' && !body.seen) throw new ConflictError('Reload the page: it is from before the last update, and an approval has to say which text it is for.');
      if (body.seen && body.seen !== card.text_hash) throw new ConflictError('This question was changed meanwhile. Look at the new text first.');

      if (body.action === 'good' && card.has_failed) {
        throw new ValidationError('This item failed an automatic check and cannot be marked good.');
      }

      const markGame = contentMarkGame(body.game);
      const markShelf = contentMarkShelf(body.market);
      const titleText = (card.preview_en.prompt || card.preview_en.heading || itemId).trim().slice(0, TITLE);

      const [prevMark] = await db<StoredMarkPreImage[]>`
        SELECT game, shelf, item_id, mark, reasons, note, title, lines, tags, made_by, member, member_id,
               marked_at::text AS marked_at, settled_by, settled_at::text AS settled_at, text_seen
          FROM harness.content_marks
         WHERE game = ${markGame} AND shelf = ${markShelf} AND item_id = ${itemId} AND member_id = ${actor.id}
         FOR UPDATE`;
      // Decision 6A: server refuses a second decision on an already-decided card so it can never count twice. What was said of
      // an older text is no decision on this one.
      // Another person's "fine" is no answer to a "no": that is taken back on purpose, or not at all.
      const [against] = body.action === 'good' ? await db<Array<{ by: string }>>`
        SELECT member AS by FROM harness.content_marks WHERE game = ${markGame} AND shelf = ${markShelf} AND item_id = ${itemId} AND mark = 'bad' AND settled_at IS NULL ORDER BY marked_at DESC LIMIT 1` : [];
      if (against) throw new ConflictError(`${against.by} said no to this question. Bring it back first.`);
      // What was called good can be taken out later; and where the checks open a question it can be looked at again.
      const goodBefore = prevMark?.mark === 'good' && (body.action !== 'good' || now!.gate === 'spot_check');
      if (prevMark && !goodBefore && !(prevMark.mark === 'bad' && prevMark.settled_at) && (prevMark.text_seen ? prevMark.text_seen === card.text_hash : prevMark.mark === 'bad')) {
        throw new ConflictError('Already done.');
      }

      // One millisecond-precision timestamp written to every row touched by this decision (avoids JS Date microsecond drift).
      const [{ ts: decisionTs }] = await db<Array<{ ts: string }>>`SELECT date_trunc('milliseconds', now())::text AS ts`;

      await db`
        INSERT INTO harness.content_marks (game, shelf, item_id, mark, reasons, note, title, lines, tags, made_by, member, member_id, marked_at, settled_by, settled_at, text_seen)
        VALUES (
          ${markGame}, ${markShelf}, ${itemId}, ${mapped.mark}, ${mapped.reasons}::text[], ${mapped.note},
          ${titleText}, ${db.json([])}, ${[body.market, card.difficulty]}::text[],
          ${HOME_GAMES[body.game].name}, ${actor.name}, ${actor.id}, ${decisionTs}::timestamptz, NULL, NULL, ${card.text_hash}
        )
        ON CONFLICT (game, shelf, item_id, member_id) DO UPDATE
          SET mark = excluded.mark, reasons = excluded.reasons, note = excluded.note, title = excluded.title, lines = excluded.lines, tags = excluded.tags, made_by = excluded.made_by,
              member = excluded.member, marked_at = excluded.marked_at, settled_by = NULL, settled_at = NULL, text_seen = excluded.text_seen`;

      const appliedMarkAt = decisionTs;
      let prevHomeItems: StoredHomeItemPreImage[] = [];
      let prevCheck: StoredCheckPreImage | null = null;
      let appliedCheckAt: string | null = null;
      let appliedOutAt: string | null = null;
      let reportId: string | null = null;

      if (mapped.hardStop) {
        appliedOutAt = decisionTs;

        // Snapshot all active cards for this (game, question_id) across markets
        const activeCards = await db<Array<{ market: string; difficulty: 'easy' | 'medium' | 'hard'; all_passed: boolean; has_failed: boolean; ready_at: string | null; ordered: boolean }>>`
          SELECT c.market, harness.home_level(c.challenge_type, c.market, c.question_id, c.difficulty) AS difficulty, c.all_passed, c.has_failed, h.ready_at::text AS ready_at, (c.order_id IS NOT NULL OR c.by_hand) AS ordered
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
          ordered: r.ordered,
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
          if (r.ordered) continue;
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
   * Takes back each "no" and each wish for a change the person has seen, on purpose. One that was said since, or said anew, stands
   * (`left`). When none does, the gate of the country decides again. A fact called wrong took it out everywhere: that is undone, or put right in HQ.
   */
  async bringBack(itemId: string, body: LocalDeskBringBackBody, actorInput: LocalDeskActor | null | undefined) {
    await assertEnabled();
    const actor = assertActor(actorInput);
    const left = await withStatementTimeout(async (tx) => {
      const db = tx as unknown as Db;
      const [card] = await db<Array<{ text_hash: string }>>`SELECT text_hash FROM harness.local_desk_cards WHERE market = ${body.market} AND challenge_type = ${body.game} AND question_id = ${itemId}::uuid AND out_at IS NULL FOR UPDATE`;
      if (!card) throw new NotFoundError('Item not found.');
      // As an approval: for a text somebody has seen.
      if (!body.text) throw new ConflictError('Reload the page: it is from before the last update, and bringing back has to say which text it is for.');
      if (body.text !== card.text_hash) throw new ConflictError('This question was changed meanwhile. Look at the new text first.');
      const done = await db`
        UPDATE harness.content_marks m SET settled_by = ${actor.name}, settled_at = now() FROM jsonb_to_recordset(${db.json(body.seen)}::jsonb) AS s (id uuid, at text)
         WHERE m.id = s.id AND m.marked_at = s.at::timestamptz AND m.game = ${contentMarkGame(body.game)} AND m.shelf = ${contentMarkShelf(body.market)} AND m.item_id = ${itemId} AND m.mark = 'bad' AND m.settled_at IS NULL`;
      if (done.count === 0) throw new ConflictError('Already done.');
      const [still] = await db<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM harness.content_marks WHERE game = ${contentMarkGame(body.game)} AND shelf = ${contentMarkShelf(body.market)} AND item_id = ${itemId} AND mark = 'bad' AND settled_at IS NULL`;
      return still!.n;
    }, READ_MS);
    const desk = await this.read(actor, { country: body.market, filter: 'out' }).catch((err: unknown) => { logger.warn({ err }, 'Local desk could not be read after a question was brought back'); return null; });
    return { itemId, market: body.market, left, desk, refreshFailed: desk === null };
  },

  /**
   * "I read it, it is right": the check that a changed question lacks, handed in by a person for exactly the text that was on their
   * screen. The question is live again at once, unless somebody doubts it. It is a decision like the others, with the same undo.
   */
  async readIt(itemId: string, body: LocalDeskReadItBody, actorInput: LocalDeskActor | null | undefined) {
    await assertEnabled();
    const actor = assertActor(actorInput);
    const done = await withStatementTimeout(async (tx) => {
      const db = tx as unknown as Db;
      const [card] = await db<Array<{ text_hash: string; refused: boolean }>>`
        SELECT c.text_hash, ${refused()} AS refused FROM harness.local_desk_cards c WHERE c.market = ${body.market} AND c.challenge_type = ${body.game} AND c.question_id = ${itemId}::uuid AND c.out_at IS NULL FOR UPDATE`;
      if (!card) throw new NotFoundError('Item not found.');
      if (card.refused) throw new ConflictError('Somebody said no to this question. Bring it back first.');
      const before = card.text_hash === body.text ? await homeChecks.read(db, { ...body, id: itemId }, actor) : null;
      if (!before) throw new ConflictError('This question was changed or checked meanwhile. Look at it again first.');
      const [decision] = await db<Array<{ id: string; live: boolean }>>`
        INSERT INTO harness.local_desk_decisions (editor_id, editor_name, game, market, question_id, action, reason, note, prev_check, applied_check_at)
        SELECT ${actor.id}::uuid, ${actor.name}, ${body.game}, ${body.market}, ${itemId}::uuid, 'good', ${READ_IT}, ${body.parts.join(', ')}, ${db.json(before as never)}, c.checked_at
          FROM harness.home_item_checks c WHERE c.challenge_type = ${body.game} AND c.question_id = ${itemId}::uuid AND c.point = 'a' AND c.market = ''
        RETURNING id, harness.local_item_open(${body.game}, ${body.market}, ${itemId}::uuid) AS live`;
      return { decisionId: decision!.id, live: decision!.live };
    }, READ_MS);
    const desk = await this.read(actor, { country: body.market, filter: 'held' }).catch((err: unknown) => { logger.warn({ err }, 'Local desk could not be read after a changed question was read'); return null; });
    return { itemId, market: body.market, ...done, desk, refreshFailed: desk === null };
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
          /** Of a changed text that was read: ReadBefore. */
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

      if (dec.reason === READ_IT) {
        const back = await homeChecks.unread(db, { game: dec.game, id: dec.question_id, at: dec.applied_check_at! }, actor.id, dec.prev_check as unknown as ReadBefore);
        if (!back) throw new ConflictError('Changed since, not undone.');
        await db`UPDATE harness.local_desk_decisions SET undone_at = now() WHERE id = ${decisionId}::uuid`;
        return { decisionId, itemId: dec.question_id, game: dec.game, market: dec.market, country: dec.market, undone: true, restoredMarkets: [] };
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
          const counted = marketsToRestore.filter((m) => !m.ordered).map((m) => m.market);
          // Every touched daily_home_items row MUST still exist and carry this decision's out_at.
          const curItems = await db<Array<{ same: boolean }>>`
            SELECT (out_at = ${dec.applied_out_at}::timestamptz) AS same
              FROM daily_home_items
             WHERE challenge_type = ${dec.game} AND question_id = ${dec.question_id}::uuid
               AND market = ANY(${db.array(counted)}::text[])
             FOR UPDATE`;
          if (curItems.length !== counted.length || curItems.some((r) => !r.same)) {
            throw new ConflictError('Changed since, not undone.');
          }
          // Every touched summary row MUST still exist before incrementing.
          const curSummaries = await db<Array<{ market: string }>>`
            SELECT market FROM harness.local_desk_summaries
             WHERE game = ${dec.game} AND market = ANY(${db.array(counted)}::text[])
             FOR UPDATE`;
          if (curSummaries.length !== counted.length) {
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
            marked_at, settled_by, settled_at, text_seen
          )
          VALUES (
            ${pm.game}, ${pm.shelf}, ${pm.item_id}, ${pm.mark}, ${pm.reasons}::text[], ${pm.note},
            ${pm.title}, ${db.json(pm.lines as never)}, ${pm.tags}::text[], ${pm.made_by}, ${pm.member}, ${pm.member_id},
            ${pm.marked_at}::timestamptz, ${pm.settled_by}, ${pm.settled_at ? db`${pm.settled_at}::timestamptz` : db`NULL`}, ${pm.text_seen ?? null}
          )
          ON CONFLICT (game, shelf, item_id, member_id) DO UPDATE
            SET mark = excluded.mark, reasons = excluded.reasons, note = excluded.note, title = excluded.title,
                lines = excluded.lines, tags = excluded.tags, made_by = excluded.made_by, member = excluded.member,
                marked_at = excluded.marked_at, settled_by = excluded.settled_by, settled_at = excluded.settled_at, text_seen = excluded.text_seen`;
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

          if (h.ordered) continue;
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

  async createOrder(body: LocalDeskCreateOrderBody, actorInput: LocalDeskActor | null | undefined) {
    await assertEnabled();
    const actor = assertActor(actorInput);
    return this.withDesk(actor, body.market, await deskOrders.create(body, actor));
  },

  async press(requestKey: string, actorInput: LocalDeskActor | null | undefined) {
    await assertEnabled();
    return deskOrders.press(requestKey, assertActor(actorInput));
  },

  async giveUpPress(requestKey: string, actorInput: LocalDeskActor | null | undefined) {
    await assertEnabled();
    return deskOrders.giveUpPress(requestKey, assertActor(actorInput));
  },

  async cancelOrder(orderId: string, actorInput: LocalDeskActor | null | undefined) {
    await assertEnabled();
    const actor = assertActor(actorInput);
    const cancelled = await deskOrders.cancel(orderId, actor);
    return this.withDesk(actor, cancelled.market, cancelled);
  },

  /** Takes back what HQ ordered by itself and nobody has brought yet. For whom orders are open. */
  async cancelRefill(orderId: string, actorInput: LocalDeskActor | null | undefined) {
    await assertEnabled();
    const actor = assertActor(actorInput);
    if (!(await mayOrder(actor))) throw new ConflictError('Orders and ideas are not open yet.');
    const cancelled = await refill.cancel(orderId, actor.name);
    return this.withDesk(actor, cancelled.market, cancelled);
  },

  async confirmIdea(ideaId: string, change: LocalDeskConfirmIdeaBody, actorInput: LocalDeskActor | null | undefined) {
    await assertEnabled();
    const actor = assertActor(actorInput);
    const done = await deskOrders.confirmIdea(ideaId, change, actor);
    return this.withDesk(actor, done.market, done);
  },

  async stopCampaign(campaignId: string, actorInput: LocalDeskActor | null | undefined) {
    await assertEnabled();
    const actor = assertActor(actorInput);
    const stopped = await deskOrders.stopCampaign(campaignId, actor);
    return this.withDesk(actor, stopped.market, stopped);
  },

  async stopTopic(topicId: string, actorInput: LocalDeskActor | null | undefined) {
    await assertEnabled();
    const actor = assertActor(actorInput);
    const stopped = await deskOrders.stopTopic(topicId, actor);
    return this.withDesk(actor, stopped.market, stopped);
  },

  async declineIdea(ideaId: string, body: LocalDeskDeclineIdeaBody, actorInput: LocalDeskActor | null | undefined) {
    await assertEnabled();
    return deskOrders.declineIdea(ideaId, body, assertActor(actorInput));
  },

  /** The saved change with the page as it is after it. It stays saved when the page cannot be read again. */
  async withDesk<T>(actor: LocalDeskActor, country: string, saved: T) {
    try {
      return { ...saved, desk: await this.read(actor, { country }), refreshFailed: false };
    } catch (err) {
      logger.warn({ err, country, editorId: actor.id }, 'Local desk: saved, but the page could not be read again');
      return { ...saved, desk: null, refreshFailed: true };
    }
  },
};
