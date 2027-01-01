import { z } from 'zod';
import { BadRequestError, ConflictError, NotFoundError } from '../../core/errors.js';
import { config } from '../../core/config.js';
import { isRoomGameEnabled } from '../room/room.config.js';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { auctionContentRepo } from '../auction/auction-content.repo.js';
import { auctionContentService, RUSSIAN_POOL_SHARE } from '../auction/auction-content.service.js';
import { auction2ContentService } from '../auction/v2/auction2-content.service.js';
import { kickOffHq } from '../room/games/zone-match/zone-match.hq.js';
import { zoneCategoryCatalog } from '../room/games/zone-match/zone-match.categories.js';
import { checkReady } from './harness.content-care.js';
import { DAILY_WRITER, MAX_OPEN_REQUESTS, REQUESTS_LOCK, writerRunsHere } from './harness.content-writer.js';

// The ranked games' Runway: they draw from a pool, not a calendar, so their runway is how much is in the pool, where
// it comes from, and its thinnest parts. Kick Off can ask the writer for more ("Write more"); what the writer makes
// is checked like every other question before it is switched on.

export const WRITE_KINDS = ['mcq', 'stat'] as const;
/** Requests that may wait at once: the writer works through them one by one. */
export { MAX_OPEN_REQUESTS };
const OPEN = ['waiting', 'writing', 'checking'] as const;

export const writeRequestBodySchema = z.object({
  categoryId: z.string().min(1).max(64).nullable(),
  kind: z.enum(WRITE_KINDS),
  wanted: z.number().int().min(1).max(100),
  requestKey: z.string().uuid().optional(),
}).strict();
export const writeRequestParamSchema = z.object({ id: z.string().uuid() });

export interface WriteRequest {
  id: string; categoryId: string | null; categoryName: string | null; kind: (typeof WRITE_KINDS)[number]; wanted: number;
  status: 'waiting' | 'writing' | 'checking' | 'done' | 'failed' | 'cancelled'; written: number; passed: number; note: string | null;
  requestedBy: string; requestedAt: string; finishedAt: string | null;
  /** Written and waiting for the daily check, which is switched off: nobody is checking them. */
  checkOff: boolean;
}

/** `need`: what the game requires of it, 0 when it has no rule. */
export interface ThinPart { id: string | null; name: string; have: number; need: number; what: string }

export interface RankedRow {
  key: string;
  label: string;
  /** What one piece of its content is, as people say it. */
  unit: string;
  /** Pieces a match can be dealt from now. */
  live: number;
  /** Short lines: how the live pool splits. */
  detail: string[];
  /** Where it comes from and how it is made, in words. */
  source: string;
  how: string;
  /** The parts with the least in them, fewest first. */
  thinnest: ThinPart[];
  added7d: number | null;
  off7d: number | null;
  state: 'healthy' | 'short' | 'empty';
  /** HQ can ask the writer for more of it. */
  canWrite: boolean;
  /** Kick Off: number questions the counted facts can still give (nightly count); null before the first report. */
  facts?: FactStock | null;
}

export interface FactStock {
  /** When the facts were counted (the nightly build on the facts server). */
  built: string;
  /** Distinct questions the facts writer can word from the counted facts. */
  total: number;
  /** Of those, not in the pool and not handed in yet (some may still be skipped as given away by a four-option question). */
  left: number;
  /** Categories with fewer than 20 left, fewest first. */
  thin: Array<{ id: string; name: string; left: number }>;
  sources: Array<{ name: string; version: string }>;
}

interface RequestRow {
  id: string; category_id: string | null; kind: WriteRequest['kind']; wanted: number; status: WriteRequest['status']; written: number; passed: number;
  note: string | null; requested_by: string; requested_at: Date; finished_at: Date | null;
}

const exists = async (table: string, db: typeof sql = sql) => {
  const [r] = await db<Array<{ ok: boolean }>>`SELECT to_regclass(${table}) IS NOT NULL AS ok`;
  return r?.ok === true;
};

/** Changes to Kick Off's pool in the last seven days: questions added or switched on, and switched off. */
async function kickOffChanges(): Promise<{ added: number; off: number } | null> {
  if (!(await exists('public.content_changes'))) return null;
  const [r] = await sql<Array<{ added: number; off: number }>>`
    SELECT count(*) FILTER (WHERE action IN ('added', 'switched_on'))::int AS added, count(*) FILTER (WHERE action IN ('switched_off', 'removed'))::int AS off
      FROM content_changes WHERE game = 'zone_match' AND at > now() - interval '7 days'`;
  return r ?? { added: 0, off: 0 };
}

async function factStock(names: Map<string, string>): Promise<FactStock | null> {
  if (!(await exists('harness.content_fact_stock'))) return null;
  const [row] = await sql<Array<{ built_at: Date; report: { wordable?: number | null; left?: number | null; unused?: Array<{ k: string; c: string[] }> | null; categories?: Array<{ category: string; wordable: number; left: number }>; sources?: Array<{ name: string; version: string }> } }>>`
    SELECT built_at, report FROM harness.content_fact_stock WHERE game = 'zone_match'`;
  if (!row || !Number.isFinite(row.built_at.getTime())) return null;
  // The count knows the pool file it was made against. With its hashes of what is left (md5 of the wording's
  // zone_prompt_key), exactly what submission refuses comes off: a wording anywhere in the pool (on or off, any kind)
  // or ever handed in. An older count without them takes off what was handed in per category.
  if (Array.isArray(row.report.unused)) {
    const handed = new Set((await sql<Array<{ k: string }>>`
      SELECT left(md5(zone_prompt_key(payload->'prompt'->>'en')), 12) AS k FROM room_pool WHERE game = 'zone_match'
      UNION SELECT left(md5(zone_prompt_key(payload->'prompt'->>'en')), 12) FROM harness.content_write_items WHERE game = 'zone_match'`).map((r) => r.k));
    const open = row.report.unused.filter((u) => !handed.has(u.k));
    const per = new Map<string, number>();
    for (const u of open) for (const c of u.c) per.set(c, (per.get(c) ?? 0) + 1);
    const cats = (row.report.categories ?? []).filter((c) => names.has(c.category)).map((c) => ({ category: c.category, wordable: c.wordable, left: per.get(c.category) ?? 0 }));
    return {
      built: row.built_at.toISOString(),
      total: row.report.wordable ?? cats.reduce((a, c) => a + c.wordable, 0),
      left: open.filter((u) => u.c.some((c) => names.has(c))).length,
      thin: cats.filter((c) => c.left < 20).sort((a, b) => a.left - b.left).map((c) => ({ id: c.category, name: names.get(c.category) ?? c.category, left: c.left })),
      sources: (row.report.sources ?? []).map((x) => ({ name: x.name, version: x.version })),
    };
  }
  const counted = await sql<Array<{ id: string; n: number }>>`
    SELECT payload->'category'->>'id' AS id, count(DISTINCT lower(payload->'prompt'->>'en'))::int AS n FROM harness.content_write_items
     WHERE game = 'zone_match' AND tag = 'stat' GROUP BY ROLLUP (1)`;
  const handedIn = new Map(counted.filter((r) => r.id !== null).map((r) => [r.id, r.n]));
  const handedInAll = counted.find((r) => r.id === null)?.n ?? 0;
  // Only categories that are still Kick Off's count: one retired since the count is not part of the stock.
  const cats = (row.report.categories ?? []).filter((c) => names.has(c.category))
    .map((c) => ({ category: c.category, wordable: c.wordable, left: Math.max(0, c.left - (handedIn.get(c.category) ?? 0)) }));
  return {
    built: row.built_at.toISOString(),
    // Each wording once (a wording can serve two categories); a count from before the totals existed sums them.
    total: row.report.wordable ?? cats.reduce((a, c) => a + c.wordable, 0),
    left: row.report.left != null ? Math.max(0, row.report.left - handedInAll) : cats.reduce((a, c) => a + c.left, 0),
    thin: cats.filter((c) => c.left < 20).sort((a, b) => a.left - b.left).map((c) => ({ id: c.category, name: names.get(c.category) ?? c.category, left: c.left })),
    sources: (row.report.sources ?? []).map((x) => ({ name: x.name, version: x.version })),
  };
}

async function kickOffRow(): Promise<RankedRow> {
  const [o, changes, catalog] = await Promise.all([kickOffHq.overview(), kickOffChanges(), zoneCategoryCatalog.get()]);
  const { bank: bankStats, matchData: matchStats } = o.statSources;
  const sum = (d: Record<string, number>) => Object.values(d).reduce((a, b) => a + b, 0);
  const cats = o.categories.map((c) => ({ id: c.id, name: c.name.en ?? c.id, questions: sum(c.questions), stats: sum(c.stats), offered: c.offered }));
  const questions = cats.reduce((a, c) => a + c.questions, 0);
  const stats = cats.reduce((a, c) => a + c.stats, 0);
  const offered = cats.filter((c) => c.offered).length;
  // A category with nothing live is retired: it neither counts as missing from the draft nor is offered more writing.
  const active = cats.filter((c) => c.questions + c.stats > 0);
  // What a match can be dealt, each category once: the ones the draft offers and the ones a random deal can fill (the dealer's own lists).
  const dealable = new Set(catalog.dealable ?? []);
  const playable = cats.filter((c) => (catalog.choosable && c.offered) || (catalog.ready && dealable.has(c.id))).reduce((a, c) => a + c.questions + c.stats, 0);
  // Thinnest against what a category needs: a number question is worth about 2.5 questions (12 needed against 30).
  const room = (c: (typeof cats)[number]) => Math.min(c.questions / o.rules.questionsNeeded, c.stats / o.rules.statsNeeded);
  const thinnest = active.sort((a, b) => room(a) - room(b)).slice(0, 6).map((c) => {
    const statShort = c.stats / o.rules.statsNeeded <= c.questions / o.rules.questionsNeeded;
    return statShort
      ? { id: c.id, name: c.name, have: c.stats, need: o.rules.statsNeeded, what: 'number questions' }
      : { id: c.id, name: c.name, have: c.questions, need: o.rules.questionsNeeded, what: 'questions' };
  });
  // The fact count is extra: a count that cannot be read leaves the rest of the row as it is.
  const facts = await factStock(new Map(active.map((c) => [c.id, c.name]))).catch((error: unknown) => {
    logger.warn({ error: error instanceof Error ? error.message : String(error) }, 'kick off fact stock unreadable');
    return null;
  });
  return {
    key: 'zone-match',
    label: 'Kick Off',
    unit: 'questions',
    live: playable,
    detail: [
      ...(isRoomGameEnabled('zone_match') ? [] : ['Off for players: these counts are what the Season 3 Kick Off will deal from']),
      catalog.choosable ? `Draft: ready, ${offered} of ${active.length} categories can be drafted` : `Draft: not ready (${offered} of ${o.rules.draftMin} categories needed)`,
      catalog.ready ? `Random matches: ready, ${dealable.size} categories can be dealt` : 'Random matches: not ready, fewer than 12 categories can be dealt',
      `${(questions + stats).toLocaleString('en')} in all: ${questions.toLocaleString('en')} four-option, ${stats.toLocaleString('en')} number questions`],
    source: `Four-option questions: the question bank and HQ's writer. Number questions: ${matchStats.toLocaleString('en')} counted from match data (World Cup database, international results, Transfermarkt match, player and transfer data, Wikipedia), ${bankStats.toLocaleString('en')} from the question bank.`,
    how: `Two checkers of different AI families work out every answer without seeing ours (a number has to come out exactly ours); only what both agree with goes live. The daily check looks again every day. Every question is in all ${o.rules.languages} languages.`,
    thinnest,
    added7d: changes?.added ?? null,
    off7d: changes?.off ?? null,
    state: !catalog.ready ? 'empty' : !catalog.choosable || offered < active.length || thinnest.some((t) => t.have < t.need * 1.25) ? 'short' : 'healthy',
    canWrite: writerRunsHere(),
    facts,
  };
}

/**
 * The published Tic Tac Toe boards of each theme (null: every theme), and how many a match can be dealt now. `different`: the
 * same without boards that were published twice.
 */
export async function ticTacToeBoards(themes: readonly string[] | null = null, db: typeof sql = sql): Promise<Array<{ theme: string; boards: number; different: number; unjudged: number; all: number }>> {
  const [daily, quarantine, judged] = [await exists('public.grid_daily_days', db), await exists('public.football_grid_content_quarantines', db), await exists('public.football_grid_board_certifications', db)];
  // What a match can be dealt, by the dealer's rules (football-grid.repo.ts selectBoardIdForUsers): not a daily's board
  // (its answers are public), not a quarantined one, and, while a judge version is active, one it certified as dealable.
  // Boards it never looked at are the dealer's last resort only: counted apart.
  const active = judged ? sql`(SELECT id FROM football_grid_judge_versions WHERE status = 'active')` : sql`NULL::uuid`;
  return db`
    WITH b AS (
      SELECT b.*, ${judged ? sql`jc.board_id IS NOT NULL AS seen, (jc.status = 'certified' AND jc.metrics->>'dealable' IS DISTINCT FROM 'false') AS certified`
                           : sql`false AS seen, false AS certified`}
        FROM football_grid_boards b
        ${judged ? sql`LEFT JOIN football_grid_board_certifications jc ON jc.judge_version_id = ${active} AND jc.board_id = b.id` : sql``}
    ), open AS MATERIALIZED (
      SELECT b.theme, b.canonical_checksum, b.seen, b.certified, (${daily ? sql`NOT EXISTS (SELECT 1 FROM grid_daily_days g WHERE g.board->>'boardId' = b.id::text)
         -- Apart, not with OR: each is looked up in a hash instead of comparing every board with every day.
         AND NOT EXISTS (SELECT 1 FROM grid_daily_days g WHERE g.board->>'checksum' = b.canonical_checksum)` : sql`true`}
         AND ${quarantine ? sql`NOT EXISTS (
               SELECT 1 FROM football_grid_content_quarantines q
                WHERE q.release_id = b.release_id AND (q.board_id IS NULL OR q.board_id = b.id) AND q.action = 'disable' AND (q.expires_at IS NULL OR q.expires_at > now())
                  AND NOT EXISTS (SELECT 1 FROM football_grid_content_quarantines newer WHERE newer.release_id = q.release_id AND newer.board_id IS NOT DISTINCT FROM q.board_id
                                    AND newer.action = 'enable' AND (newer.created_at, newer.id) > (q.created_at, q.id)))` : sql`true`}) AS usable
        FROM b JOIN football_grid_content_releases r ON r.id = b.release_id WHERE r.status = 'published'${themes ? sql` AND b.theme = ANY(${[...themes]}::text[])` : sql``}
    )
    SELECT theme,
           count(*) FILTER (WHERE usable AND (${active} IS NULL OR certified))::int AS boards,
           count(DISTINCT canonical_checksum) FILTER (WHERE usable AND (${active} IS NULL OR certified))::int AS different,
           count(*) FILTER (WHERE usable AND ${active} IS NOT NULL AND NOT seen)::int AS unjudged,
           count(*)::int AS all
      FROM open GROUP BY theme ORDER BY boards`;
}

async function ticTacToeRow(): Promise<RankedRow | null> {
  if (!(await exists('public.football_grid_boards'))) return null;
  const rows = await ticTacToeBoards();
  const live = rows.reduce((a, r) => a + r.boards, 0);
  const all = rows.reduce((a, r) => a + r.all, 0);
  const unjudged = rows.reduce((a, r) => a + r.unjudged, 0);
  return {
    key: 'football-grid', label: 'Tic Tac Toe', unit: 'boards', live,
    detail: [`${rows.length} themes`, `${(all - live).toLocaleString('en')} more published but left out (used by a daily, quarantined, or not certified by the answer judge)`,
      ...(unjudged > 0 ? [`${unjudged.toLocaleString('en')} of those never judged: dealt only when no certified board is left`] : [])],
    source: 'Boards built from the footballer data (clubs, countries, trophies) with every right answer listed.',
    how: 'Content releases are checked by scripts and loaded by a person.',
    // The game has no minimum per theme: the counts are shown as they are.
    thinnest: rows.slice(0, 6).map((r) => ({ id: null, name: r.theme.charAt(0).toUpperCase() + r.theme.slice(1), have: r.boards, need: 0, what: 'boards' })),
    added7d: null, off7d: null,
    state: live === 0 ? 'empty' : 'healthy',
    canWrite: false,
  };
}

async function auctionRow(): Promise<RankedRow | null> {
  const source = 'Player clue cards generated from the footballer data, verified by a second model.';
  const how = 'Generated and verified by the card pipeline; a person publishes them.';
  // Auction 2.0 (one flag picks the mode for new matches) deals ranked from packs, not from clue cards.
  if (config.AUCTION_V2_ENABLED) {
    const rotation = await auction2ContentService.rankedRotation();
    const playable = rotation.entries.filter((e) => e.playable);
    const word = rotation.from === 'packs' ? 'packs' : 'categories';
    return {
      key: 'auction', label: 'Auction', unit: `ranked ${word} that can be played`, live: playable.length,
      detail: [`Auction 2.0: ranked deals from ${word}`, `${rotation.entries.length - playable.length} more in the rotation without enough players`],
      source: rotation.from === 'packs' ? 'Packs of player cards built from the footballer data.' : 'Categories of players built from the footballer data.',
      how: 'Packs are made and switched on in the Auction pages of HQ.',
      thinnest: [...rotation.entries].sort((x, y) => x.players - y.players).slice(0, 4)
        .map((e) => ({ id: null, name: e.title, have: e.players, need: 0, what: 'players' })),
      added7d: null, off7d: null,
      state: playable.length === 0 ? 'empty' : playable.length < rotation.entries.length ? 'short' : 'healthy',
      canWrite: false,
    };
  }
  // Counted as the dealer deals (active, picture, prices, position, enough valued seasons), in every language Auction
  // offers. Matchmaking's own rule (auction-content.service): an optional language deals only with 95% of English's
  // usable cards, else its players get English; a required language deals whatever it has, and none at all stops it.
  const perLocale = await auctionContentRepo.dealableCoverage();
  const en = perLocale.find((r) => r.locale === 'en')?.cards ?? 0;
  const optional = (l: (typeof perLocale)[number]['locale']) => auctionContentService.isOptionalContentLocale(l);
  const english = perLocale.filter((r) => r.locale !== 'en' && optional(r.locale) && !(r.cards > 0 && r.cards >= en * RUSSIAN_POOL_SHARE)).map((r) => r.locale);
  const blocked = perLocale.filter((r) => (r.locale === 'en' || !optional(r.locale)) && r.cards === 0).map((r) => r.locale);
  const own = perLocale.filter((r) => !english.includes(r.locale) && !blocked.includes(r.locale));
  const live = blocked.length ? 0 : await auctionContentRepo.dealablePlayersInEvery(own.map((r) => r.locale));
  const rows = [...perLocale].sort((a, b) => a.players - b.players);
  const best = rows.at(-1)?.players ?? 0;
  return {
    key: 'auction', label: 'Auction', unit: 'players in every language that deals its own cards', live,
    detail: [`${best.toLocaleString('en')} players in the best-covered language`, `${rows.length} languages`,
      ...(blocked.length ? [`Cannot be dealt (no cards): ${blocked.join(', ')}`] : []),
      english.length ? `Dealt in English for now: ${english.join(', ')}` : 'Every language deals its own cards'],
    source, how,
    thinnest: rows.slice(0, 4).map((r) => ({ id: null, name: r.locale, have: r.players, need: best, what: 'players' })),
    added7d: null, off7d: null,
    state: blocked.length || live === 0 ? 'empty' : english.length > 0 ? 'short' : 'healthy',
    canWrite: false,
  };
}

async function skyShotRow(): Promise<RankedRow | null> {
  if (!(await exists('public.sky_shot_questions'))) return null;
  const rows = await sql<Array<{ status: string; n: number }>>`SELECT status, count(*)::int AS n FROM sky_shot_questions GROUP BY 1`;
  const of = (s: string) => rows.find((r) => r.status === s)?.n ?? 0;
  // Ready and not yet given a day (as the Sky Shot page counts them); the days already made are listed apart.
  const days = await exists('public.sky_shot_days');
  const [w] = days ? await sql<Array<{ waiting: number; ahead: number }>>`
    SELECT (SELECT count(*) FROM sky_shot_questions q WHERE q.status = 'ready'
              AND NOT EXISTS (SELECT 1 FROM sky_shot_days d WHERE d.prompts->'prompts' @> jsonb_build_array(jsonb_build_object('id', q.id))))::int AS waiting,
           (SELECT count(*) FROM sky_shot_days WHERE day >= (now() AT TIME ZONE 'Asia/Tbilisi')::date)::int AS ahead` : [{ waiting: of('ready'), ahead: 0 }];
  return {
    key: 'sky-shot', label: 'Sky Shot', unit: 'questions not yet given a day', live: w!.waiting,
    detail: [`${w!.ahead} days made from today`, `${of('draft')} still being written`],
    source: 'Questions with every answer ranked by how rare it is, from the footballer data.',
    how: 'Written and checked on the Sky Shot page in HQ.',
    thinnest: [],
    added7d: null, off7d: null,
    state: w!.waiting === 0 && w!.ahead === 0 ? 'empty' : 'healthy',
    canWrite: false,
  };
}

function requestOf(r: RequestRow, names: Map<string, string>, checkOn = true): WriteRequest {
  return {
    id: r.id, categoryId: r.category_id, categoryName: r.category_id ? (names.get(r.category_id) ?? r.category_id) : null, kind: r.kind, wanted: r.wanted,
    status: r.status, written: r.written, passed: r.passed, note: r.note, requestedBy: r.requested_by, requestedAt: r.requested_at.toISOString(),
    finishedAt: r.finished_at?.toISOString() ?? null, checkOff: r.status === 'checking' && !checkOn,
  };
}

async function categoryNames(): Promise<Map<string, string>> {
  const o = await kickOffHq.overview();
  return new Map(o.categories.map((c) => [c.id, c.name.en ?? c.id]));
}

export const rankedRunway = {
  async get(): Promise<{ games: RankedRow[]; requests: WriteRequest[] }> {
    const games = (await Promise.all([kickOffRow(), ticTacToeRow(), auctionRow(), skyShotRow()])).filter((g): g is RankedRow => g !== null);
    return { games, requests: await this.requests() };
  },

  /** The open requests and the last finished ones. */
  async requests(): Promise<WriteRequest[]> {
    if (!(await exists('harness.content_write_requests'))) return [];
    const rows = await sql<RequestRow[]>`
      (SELECT * FROM harness.content_write_requests WHERE status = ANY(${[...OPEN]}) ORDER BY requested_at)
      UNION ALL
      (SELECT * FROM harness.content_write_requests WHERE NOT status = ANY(${[...OPEN]}) ORDER BY coalesce(finished_at, updated_at) DESC LIMIT 10)`;
    const names = await categoryNames();
    // Written questions wait for the daily check: while it cannot run, nobody is checking them, and HQ says so.
    const check = await checkReady();
    return rows.map((r) => requestOf(r, names, check.ready));
  },

  async ask(body: z.infer<typeof writeRequestBodySchema>, by: string): Promise<WriteRequest> {
    // The writer and the jobs that expire requests run only where writerRunsHere: a request elsewhere would wait forever.
    if (!writerRunsHere()) throw new ConflictError('The writer is not running here: it runs on the live site once Kick Off is on there.');
    const names = await categoryNames();
    if (body.categoryId !== null && !names.has(body.categoryId)) throw new NotFoundError('No such Kick Off category');
    const askedAs = `${body.kind}|${body.categoryId ?? ''}|${body.wanted}`;
    const row = await sql.begin(async (t) => {
      const tx = t as unknown as typeof sql;
      // One request at a time per person's click: the lock keeps two clicks from both passing the limit.
      await tx`SELECT pg_advisory_xact_lock(hashtext(${REQUESTS_LOCK}))`;
      // The same click again (its answer was lost): that request, whatever has happened to it since.
      if (body.requestKey) {
        const [had] = await tx<Array<RequestRow & { asked_as: string | null }>>`SELECT * FROM harness.content_write_requests WHERE request_key = ${body.requestKey}::uuid`;
        if (had) {
          if (had.asked_as !== askedAs) throw new ConflictError('This click was already sent as another request.');
          return had;
        }
      }
      const ended = body.categoryId === null ? [] : await tx`SELECT 1 FROM harness.local_topics WHERE category_id = ${body.categoryId}::uuid AND state IN ('stopped', 'short') FOR SHARE`;
      if (ended.length) throw new ConflictError('This Kick Off topic for one country was stopped. Nothing more is written for it.');
      const [open] = await tx<Array<{ n: number }>>`SELECT count(*)::int AS n FROM harness.content_write_requests WHERE game = 'zone_match' AND status = ANY(${[...OPEN]}) AND requested_by <> ${DAILY_WRITER}`;
      if ((open?.n ?? 0) >= MAX_OPEN_REQUESTS) throw new ConflictError(`${MAX_OPEN_REQUESTS} requests are already waiting. Let the writer finish some first.`);
      const [same] = await tx<Array<{ id: string }>>`
        SELECT id FROM harness.content_write_requests
         WHERE game = 'zone_match' AND status = 'waiting' AND kind = ${body.kind} AND category_id IS NOT DISTINCT FROM ${body.categoryId}`;
      if (same) throw new ConflictError('The same request is already waiting.');
      const [r] = await tx<RequestRow[]>`
        INSERT INTO harness.content_write_requests (game, category_id, kind, wanted, requested_by, request_key, asked_as)
        VALUES ('zone_match', ${body.categoryId}, ${body.kind}, ${body.wanted}, ${by}, ${body.requestKey ?? null}, ${body.requestKey ? askedAs : null}) RETURNING *`;
      return r!;
    });
    return requestOf(row, names);
  },

  /** Only a request the writer has not started can be taken back. */
  async cancel(id: string): Promise<WriteRequest> {
    const [row] = await sql<RequestRow[]>`
      UPDATE harness.content_write_requests SET status = 'cancelled', updated_at = now(), finished_at = now()
       WHERE id = ${id} AND status = 'waiting' RETURNING *`;
    if (!row) {
      const [any] = await sql<Array<{ status: string }>>`SELECT status FROM harness.content_write_requests WHERE id = ${id}`;
      if (!any) throw new NotFoundError('No such request');
      if (any.status === 'cancelled') throw new ConflictError('This request was already cancelled.');
      if (any.status === 'writing' || any.status === 'checking') throw new BadRequestError('The writer has already started this request.');
      throw new BadRequestError(`This request is already ${any.status}.`);
    }
    return requestOf(row, await categoryNames());
  },
};
