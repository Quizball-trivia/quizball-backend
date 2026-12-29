import { AuthorizationError, NotFoundError, ValidationError } from '../../core/errors.js';
import { sql, withStatementTimeout } from '../../db/index.js';
import { releaseDay } from '../daily/daily.calendar.js';
import { hqService } from '../hq/hq.service.js';
import { marketsService } from '../markets/index.js';
import { homeChecks } from './harness.home-checks.js';
import { HOME_GAMES, seenOf, shownOf, statesOf, type CheckRow, type HomeQuestion } from './harness.home-checks.rules.js';
import { homeStock, type HomeStockLine } from './harness.home-stock.js';
import { TITLE } from './harness.marks.js';
import {
  COUNTRY_META,
  GAME_META,
  LOCAL_DESK_GAMES,
  buildNeeds,
  buildPlayerPreview,
  checkDetail,
  contentMarkGame,
  mapReviewToMark,
  toDeskCheckState,
  type LocalDeskGame,
  type LocalDeskGameOrDay,
  type LocalDeskReviewBody,
  type LocalDeskUndoQuery,
} from './harness.local-desk.pure.js';

// HQ -> Local content (Tato's desk): Step 1 reading (true stock, needs, checks a-g, review queue, 0 live while
// owner switches are off) and Step 2 deciding (Good / Change / Not good via harness.content_marks, with an
// immediate stop when Tato marks a fact wrong).
//
// Hard guards:
// - Everything is behind `local_desk.on` in harness.policies (starts OFF).
// - Access requires an active human HQ member (Tato's HQ login and admins).
// - No button or endpoint here can touch any live country switch.
// - No Claude seat is connected until chosen in HQ (`local_desk.agent_seat`); subscriptions only, never API keys.

type Db = typeof sql;
const READ_MS = 15_000;
const REVIEW_LIMIT = 40;
const SHELF = 'home';

const COUNTRY_ORDER = ['ge', 'tr', 'es', 'it', 'uk', 'fr', 'de', 'br'] as const;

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

async function assertMember(userId: string | null | undefined) {
  const me = await hqService.actingMember(userId);
  if (me.kind !== 'human' || me.status !== 'active') {
    throw new AuthorizationError('Only active HQ team members can use Local Desk.');
  }
  return me;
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
      seatLabel: 'No Claude seat connected yet',
      seatLabelKa: 'Claude ანგარიში ჯერ არ არის მიბმული',
      secondReader: 'GPT (blind check)',
      isOn: false,
      status: 'unconnected' as const,
      currentTask: null,
      weeklyUsed: null,
      weeklyLimit: null,
      resetsAt: null,
      resetsAtKa: null,
      scope: "Only Tato's lines and orders",
    };
  }

  const [seat] = await sql<SeatAccountRow[]>`
    SELECT id, label, status, soft_pct, state, windows
      FROM harness.accounts WHERE id = ${seatId}`;

  if (!seat) {
    return {
      name: "Tato's Scout",
      seatConnected: false,
      seatLabel: 'Seat not found in HQ accounts',
      seatLabelKa: 'ანგარიში HQ-ში ვერ მოიძებნა',
      secondReader: 'GPT (blind check)',
      isOn: false,
      status: 'unconnected' as const,
      currentTask: null,
      weeklyUsed: null,
      weeklyLimit: null,
      resetsAt: null,
      resetsAtKa: null,
      scope: "Only Tato's lines and orders",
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
    secondReader: 'GPT (blind check)',
    isOn: active,
    status: !active ? ('paused' as const) : full ? ('empty' as const) : ('idle' as const),
    currentTask: null,
    weeklyUsed: used,
    weeklyLimit: seat.soft_pct,
    resetsAt: reset.en,
    resetsAtKa: reset.ka,
    scope: "Only Tato's lines and orders",
  };
}

interface RawReviewRow extends HomeQuestion {
  game: LocalDeskGame;
  market: string;
  why: string;
  created_at: Date;
}

async function loadReviewQueue(memberId: string, now: number) {
  const rows = await withStatementTimeout(async (tx) => {
    const db = tx as unknown as Db;
    const candidates = await db<RawReviewRow[]>`
      SELECT h.challenge_type AS game, h.market, h.why, h.created_at,
             q.id, q.difficulty, q.prompt, qp.payload
        FROM daily_home_items h
        JOIN questions q ON q.id = h.question_id
        JOIN question_payloads qp ON qp.question_id = q.id
       WHERE h.out_at IS NULL
         AND h.challenge_type = ANY(${db.array([...LOCAL_DESK_GAMES])}::text[])
         AND q.status = 'published' AND q.visibility = 'public' AND q.ranked_eligible = true
         AND NOT EXISTS (
           SELECT 1 FROM harness.content_marks m
            WHERE m.game = 'local-' || h.challenge_type
              AND m.shelf = ${SHELF}
              AND m.item_id = h.question_id::text
              AND m.member_id = ${memberId}
         )
       ORDER BY
         CASE h.market WHEN 'ge' THEN 0 WHEN 'tr' THEN 1 ELSE 2 END,
         h.ready_at NULLS FIRST,
         h.created_at DESC
       LIMIT ${REVIEW_LIMIT}`;

    if (candidates.length === 0) return [];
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

    return candidates.map((row) => {
      const itemChecks = checksByKey.get(`${row.game}|${row.id}`) ?? [];
      const states = statesOf(row.game, row.market, row, itemChecks);
      const sourceRow = itemChecks.find((c) => c.point === 'a' && c.passed);
      const failedPoints = states.filter((s) => s.state === 'failed');
      const gMeta = GAME_META[row.game];
      const cMeta = COUNTRY_META[row.market];
      const rel = relativeTime(new Date(row.created_at), now);
      const level = row.difficulty === 'easy' || row.difficulty === 'hard' ? row.difficulty : 'medium';

      return {
        id: row.id,
        country: row.market,
        game: row.game,
        gameName: gMeta.name,
        gameNameKa: gMeta.nameKa,
        level,
        where: `${gMeta.whereEn(cMeta?.name ?? row.market.toUpperCase())}`,
        whereKa: `${gMeta.whereKa(cMeta?.nameKa ?? row.market.toUpperCase())}`,
        madeBy: 'HQ local pipeline',
        madeAt: rel.en,
        madeAtKa: rel.ka,
        ...(failedPoints.length > 0 && {
          blockedReason: `Blocked by check ${failedPoints.map((p) => p.point).join(', ')}: ${failedPoints.map((p) => p.note || 'failed').join('; ')}`,
          blockedReasonKa: `დაბლოკილია შემოწმებით (${failedPoints.map((p) => p.point).join(', ')})`,
        }),
        previewEn: buildPlayerPreview(row, 'en'),
        previewKa: buildPlayerPreview(row, 'ka'),
        proof: {
          quote: sourceRow?.note?.trim() || row.why,
          sourceTitle: sourceRow?.url ? new URL(sourceRow.url).hostname : 'Football DB / local record',
          sourceUrl: sourceRow?.url ?? '',
        },
        checks: states.map((s) => ({
          key: s.point,
          state: toDeskCheckState(s.state),
          detail: checkDetail(s.point, s.state, s.guess, s.note, s.by),
        })),
      };
    });
  }, READ_MS);

  return rows;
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
          ? `${l.days} days built in local copy · switched off (0 live)`
          : `${l.days} / ${l.daysIfOpenPass} days if open checks pass${l.failed > 0 ? ` · ${l.failed} failed` : ''}`;
      const daysLabelKa = l.on
        ? `${l.days} დღე ლაივში`
        : isWholeDay
          ? `${l.days} დღე აწყობილია · გამორთულია (0 ლაივში)`
          : `${l.days} / ${l.daysIfOpenPass} დღე თუ ღია შემოწმება გავა${l.failed > 0 ? ` · ${l.failed} ჩავარდა` : ''}`;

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
        builtOff: !l.on && isWholeDay ? l.days : 0,
        live: l.on ? l.days : 0,
        daysLabel,
        daysLabelKa,
        plays: 0,
        solveRate: null as number | null,
      };
    })
    .sort((a, b) => {
      const ordA = COUNTRY_ORDER.indexOf(a.country as (typeof COUNTRY_ORDER)[number]);
      const ordB = COUNTRY_ORDER.indexOf(b.country as (typeof COUNTRY_ORDER)[number]);
      return (ordA === -1 ? 99 : ordA) - (ordB === -1 ? 99 : ordB) || a.game.localeCompare(b.game);
    });
}

export const localDesk = {
  /** Step 1: full truthful snapshot of local needs, stock, checks a-g, review queue, and agent state. */
  async read(userId: string | null | undefined) {
    await assertEnabled();
    const me = await assertMember(userId);
    const now = Date.now();
    const today = releaseDay(new Date(now));

    const [stock, markets, policyRows, reviewQueue] = await Promise.all([
      homeStock(today),
      marketsService.list(),
      sql<PolicyRow[]>`SELECT key, value FROM harness.policies WHERE key LIKE 'local_desk.%'`,
      loadReviewQueue(me.id, now),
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
      const shortGames = mine.filter((l) => l.daysIfOpenPass < stock.floor).length;
      const gateRaw = policies.get(`local_desk.gate.${code}`);
      const gate = gateRaw === 'spot_check' ? ('spot_check' as const) : ('wait_for_good' as const);
      return {
        code,
        name: meta.name,
        nameKa: meta.nameKa,
        flag: meta.flag,
        ownerLive,
        shortGames,
        firstWave: meta.firstWave,
        gate,
      };
    });

    const needs = buildNeeds(stock.lines, marketNames, stock.floor);
    const madeBatches = buildMadeBatches(stock.lines, marketNames);

    const liveDays = stock.lines.filter((l) => l.on).reduce((sum, l) => sum + l.days, 0);
    const builtSwitchedOffDays = stock.lines
      .filter((l) => !l.on && l.share === 'day')
      .reduce((sum, l) => sum + l.days, 0);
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
      agent,
      countries,
      needs,
      reviewQueue,
      madeSummary: {
        liveDays,
        builtSwitchedOffDays,
        waitingChecks,
        failedChecks,
      },
      madeBatches,
    };
  },

  /** Step 2: Good / Change / Not good on a home item (harness.content_marks). A wrong fact stops the item at once. */
  async review(itemId: string, body: LocalDeskReviewBody, userId: string | null | undefined) {
    await assertEnabled();
    const me = await assertMember(userId);
    const mapped = mapReviewToMark(body);

    return withStatementTimeout(async (tx) => {
      const db = tx as unknown as Db;
      const [item] = await db<Array<HomeQuestion & { why: string }>>`
        SELECT q.id, q.difficulty, q.prompt, qp.payload, h.why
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
      await db`
        INSERT INTO harness.content_marks (game, shelf, item_id, mark, reasons, note, title, lines, tags, made_by, member, member_id)
        VALUES (
          ${markGame}, ${SHELF}, ${itemId}, ${mapped.mark}, ${mapped.reasons}::text[], ${mapped.note},
          ${shown.title.trim().slice(0, TITLE)}, ${db.json(shown.lines)}, ${[body.market, item.difficulty]}::text[],
          ${HOME_GAMES[body.game].name}, ${me.name}, ${me.id}
        )
        ON CONFLICT (game, shelf, item_id, member_id) DO UPDATE
          SET member = excluded.member, mark = excluded.mark, reasons = excluded.reasons, note = excluded.note,
              title = excluded.title, lines = excluded.lines, tags = excluded.tags, made_by = excluded.made_by,
              marked_at = now(), settled_by = NULL, settled_at = NULL`;

      // A fact Tato knows to be wrong stops the item at once across every country and prevents settle() re-enabling it.
      if (mapped.hardStop) {
        await db`
          UPDATE daily_home_items
             SET out_at = now(), ready_at = NULL
           WHERE challenge_type = ${body.game} AND question_id = ${itemId}::uuid`;
        const seen = seenOf('b', item);
        if (seen) {
          await db`
            INSERT INTO harness.home_item_checks (challenge_type, question_id, point, market, passed, checked_by, guess, note, seen)
            VALUES (${body.game}, ${itemId}::uuid, 'b', '', false, ${`person:${me.name}`.slice(0, 80)}, false, ${mapped.note.slice(0, 600)}, ${seen})
            ON CONFLICT (question_id, challenge_type, point, market) DO UPDATE
              SET passed = false, checked_by = excluded.checked_by, guess = false, note = excluded.note, seen = excluded.seen, checked_at = now()`;
        }
      }

      const eventMsg = mapped.hardStop
        ? `${me.name} stopped ${body.game} item ${itemId} (${body.market}): fact marked wrong`
        : `${me.name} marked ${body.game} item ${itemId} (${body.market}) as ${body.action}${mapped.note ? `: ${mapped.note}` : ''}`;
      await db`INSERT INTO harness.events (type, level, message) VALUES ('steering', 'info', ${eventMsg.slice(0, 1000)})`.catch(() => undefined);

      return {
        itemId,
        game: body.game,
        market: body.market,
        action: body.action,
        mark: mapped.mark,
        hardStop: mapped.hardStop,
        by: me.name,
      };
    }, READ_MS);
  },

  /** Step 2 Undo: removes this editor's mark, and reverses their own fact-wrong hard-stop if they set it. */
  async undoReview(itemId: string, query: LocalDeskUndoQuery, userId: string | null | undefined) {
    await assertEnabled();
    const me = await assertMember(userId);
    const markGame = contentMarkGame(query.game);
    const personBy = `person:${me.name}`.slice(0, 80);

    const restored = await withStatementTimeout(async (tx) => {
      const db = tx as unknown as Db;
      await db`
        DELETE FROM harness.content_marks
         WHERE game = ${markGame} AND shelf = ${SHELF} AND item_id = ${itemId} AND member_id = ${me.id}`;

      const removedCheck = await db`
        DELETE FROM harness.home_item_checks
         WHERE challenge_type = ${query.game} AND question_id = ${itemId}::uuid
           AND point = 'b' AND market = '' AND NOT passed AND checked_by = ${personBy}
        RETURNING question_id`;

      if (removedCheck.length > 0) {
        await db`
          UPDATE daily_home_items SET out_at = NULL
           WHERE challenge_type = ${query.game} AND question_id = ${itemId}::uuid AND out_at IS NOT NULL`;
        return true;
      }
      return false;
    }, READ_MS);

    if (restored) {
      await homeChecks.settle([itemId]);
    }

    return { itemId, game: query.game, market: query.market, undone: true, restored };
  },
};
