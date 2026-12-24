import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { createDailyContentStore } from '../daily/daily.content.js';
import { createDailyRunsRepo } from '../daily/daily.repo.js';
import { createDailyService } from '../daily/daily.service.js';
import { asRoomLocale, type RoomLocale } from '../room/room.types.js';
import { CONTENT_REFRESH_MS, LEADERBOARD_CACHE_MS, LEADERBOARD_TOP } from './codenames.constants.js';
import { codenamesWordsCalendar, releaseDay, WORDS_START } from './codenames.days.js';
import * as rules from './codenames.rules.js';
import type { CodenamesRunRow, DayKind, LeaderboardEntry, Player, RunFlip, RunState } from './codenames.types.js';
import { WORDS_BOARD } from '../room/games/codenames/codenames.rules.js';
import { boardFor, wordBoardsSchema, type WordBoard, type WordBoards } from './codenames.word-days.js';

/** Past boards stay open this long; an older run keeps its score. (A day is about 70 KB: a year of them is not kept in memory.) */
const ARCHIVE_DAYS = 45;

interface WordDayRow { day: string; number: number; contentVersion: number; boards: unknown }
export interface IndexedWordDay { day: string; number: number; contentVersion: number; boards: WordBoards }

export interface PublicWordRunState {
  day: string;
  /** The language this run's words are in (the one it was started in). */
  lang: RoomLocale;
  /** `kind` once flipped, or for every card once the run is over; then both meanings too. */
  cards: Array<{ id: string; word: string; kind: DayKind | null; football?: string; other?: string }>;
  clues: Array<{ word: string; count: number; cards?: WordBoard['clues'][number]['cards'] }>;
  totalClues: number;
  clue: number;
  guessesLeft: number;
  flips: RunFlip[];
  done: boolean;
  end: RunState['end'];
  found: number;
  total: number;
  misses: number;
  score: number;
  ranked: boolean;
  disclosed: boolean;
  rank?: number;
}

const runs = createDailyRunsRepo<RunState, CodenamesRunRow, LeaderboardEntry, WordDayRow>(
  { runs: 'codenames_runs', days: 'codenames_word_days', payload: 'boards', stat: 'misses' },
  { statTiebreak: false },
);

export const codenamesWordRepo = {
  ...runs,
  async loadDays(): Promise<WordDayRow[]> {
    const rows = await sql<Array<Omit<WordDayRow, 'contentVersion'> & { contentVersion: string | number }>>`
      SELECT day::text AS day, number, content_version AS "contentVersion", boards FROM codenames_word_days
      WHERE day BETWEEN (now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date - ${ARCHIVE_DAYS}::int AND (now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date + 1
      ORDER BY day
    `;
    return rows.map((row) => ({ ...row, contentVersion: Number(row.contentVersion) }));
  },
  /** Also changes at midnight, when the window of days that are read moves on. */
  async daysFingerprint(): Promise<string> {
    return `${releaseDay(new Date())}|${await runs.daysFingerprint()}`;
  },
};

export function indexWordDay(row: WordDayRow): IndexedWordDay | null {
  const boards = wordBoardsSchema.safeParse(row.boards);
  return boards.success ? { day: row.day, number: row.number, contentVersion: row.contentVersion, boards: boards.data } : null;
}

export function publicWordState(s: RunState, dayId: string, boards: WordBoards | null, extra: { ranked: boolean; rank?: number }): PublicWordRunState {
  const board = boards && boardFor(boards, s.lang);
  const flipped = new Map(s.flips.map((f) => [f.card, f.kind]));
  const reached = s.done ? board?.clues.length ?? 0 : Math.min(s.clue + 1, board?.clues.length ?? 0);
  return {
    day: dayId,
    lang: boards && s.lang && !boards[s.lang] ? 'en' : s.lang ?? 'en',
    cards: (board?.cards ?? []).map((c, i) => (s.done
      ? { id: c.id, word: c.word, kind: c.kind, football: c.football, other: c.other }
      : { id: c.id, word: c.word, kind: flipped.get(i) ?? null })),
    clues: (board?.clues ?? []).slice(0, reached).map((c) => (s.done ? c : { word: c.word, count: c.count })),
    totalClues: board?.clues.length ?? 0,
    clue: s.clue,
    guessesLeft: board ? rules.guessesLeft(s, board) : 0,
    flips: s.flips,
    done: s.done,
    end: s.end,
    found: rules.found(s),
    total: WORDS_BOARD.starting,
    misses: rules.misses(s),
    score: rules.score(s),
    ranked: extra.ranked,
    disclosed: s.done,
    ...(extra.rank !== undefined ? { rank: extra.rank } : {}),
  };
}

const content = createDailyContentStore(
  { fingerprint: () => codenamesWordRepo.daysFingerprint(), load: () => codenamesWordRepo.loadDays() },
  indexWordDay,
  { refreshMs: CONTENT_REFRESH_MS, now: () => Date.now(), log: logger, label: 'Football Codenames words' },
);

const core = createDailyService<RunState, CodenamesRunRow, LeaderboardEntry, IndexedWordDay, PublicWordRunState>(
  { repo: codenamesWordRepo, content: () => content.get(), contentStale: () => content.invalidate(), now: () => new Date() },
  {
    newState: (context) => ({ ...rules.newState(), lang: asRoomLocale(context?.locale) ?? 'en' }),
    project: (s) => s,
    rebase: (s) => ({ ...rules.newState(), lang: s.lang }),
    completion: (s) => (s.done ? { score: rules.score(s), stat: rules.misses(s) } : null),
    publicState: (s, run, day, _now, extra) => publicWordState(s, run.day, day?.boards ?? null, extra),
  },
  {
    rewards: { game: 'codenames_daily', good: (s) => rules.found(s) >= WORDS_BOARD.starting && rules.misses(s) === 0, played: (s) => s.flips.length > 0 },
    calendar: codenamesWordsCalendar, rankedFrom: WORDS_START, leaderboardTop: LEADERBOARD_TOP, leaderboardCacheMs: LEADERBOARD_CACHE_MS,
  },
);

/**
 * The daily Codenames on word boards: everyone gets a board in their own language, all ranked on one table (the same
 * 9 / 8 / 7 / 1 split and four clues everywhere). The runs share codenames_runs with the picture boards before them.
 */
export const codenamesWordDaily = {
  start: (day: string, player: Player, contentVersion?: number, locale?: string) => core.start(day, player, contentVersion, { locale }),
  flip: (player: Player, runId: string, version: number, card: number) =>
    core.mutate(player, runId, version, (s, day) => ({ state: rules.flip(s, boardFor(day.boards, s.lang), card) })),
  stop: (player: Player, runId: string, version: number) =>
    core.mutate(player, runId, version, (s, day) => ({ state: rules.stop(s, boardFor(day.boards, s.lang)) })),
  current: (player: Player, day: string | undefined) => core.current(player, day),
  boards: () => core.boards(),
  async review(dayId: string, locale: string | undefined) {
    const day = await core.closedDay(dayId);
    return { day: dayId, ...boardFor(day.boards, asRoomLocale(locale)) };
  },
  leaderboard: (day: string | undefined, userId: string | null) => core.leaderboard(day, userId),
};
