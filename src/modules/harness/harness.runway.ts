import { sql } from '../../db/index.js';
import { LAST_DAY as BUSCAMINAS_LAST, releaseDay } from '../buscaminas/buscaminas.days.js';
import { cardDetectiveCalendar, cardDetectiveToday } from '../daily-challenges/card-detective.days.js';
import { codenamesWordsCalendar, WORDS_START as CODENAMES_WORDS_START } from '../codenames/codenames.days.js';
import { conexionesCalendar } from '../conexiones/conexiones.days.js';
import { darts501Calendar } from '../darts501-daily/darts501-daily.days.js';
import { datoFalsoCalendar } from '../dato-falso/dato-falso.days.js';
import { draftCalendar } from '../draft/draft-daily.days.js';
import { footballRaceCalendar } from '../football-race/football-race.days.js';
import { gridDailyCalendar } from '../grid-daily/grid-daily.days.js';
import { newGames } from '../games/new-games.js';
import { minutoCalendar } from '../minuto/minuto.days.js';
import { nameChainCalendar } from '../name-chain-daily/name-chain-daily.days.js';
import { pistasCalendar } from '../pistas/pistas.days.js';
import { sharedPlayerCalendar } from '../shared-player-daily/shared-player-daily.days.js';
import { builderView, type LiveCheck } from '../sky-shot/sky-shot.builder.js';
import { RANKED_START as SKY_SHOT_START, skyShotCalendar } from '../sky-shot/sky-shot.days.js';
import { tenableCalendar } from '../tenable-daily/tenable-daily.days.js';
import { ultimoCalendar } from '../ultimo/ultimo.days.js';

// Runway: how many days of content each daily game has left. A game ends at
// the earlier of two things: its last stored day, and the last day its code
// allows (a fixed calendar ends there whatever is stored). The Content tab
// shows both, so a game never runs out unnoticed.

const OPEN = '9999-12-31';

/** Every daily game: its days table and the last day its calendar allows. Add a game here when it gets a days table. */
/** `startsOn`: a game not played yet counts its days from its first day, not from today. `today`: the day its players are on, when it does not turn with the others. */
export const DAILY_GAMES: ReadonlyArray<{ key: string; label: string; table: string; lastAllowed: string; startsOn?: string; today?: (now: Date) => string }> = [
  { key: 'buscaminas', label: 'Minesweeper', table: 'buscaminas_days', lastAllowed: BUSCAMINAS_LAST },
  { key: 'card-detective', label: 'Card Detective', table: 'card_detective_days', lastAllowed: cardDetectiveCalendar.LAST_DAY, today: cardDetectiveToday },
  { key: 'codenames', label: 'Codenames', table: 'codenames_word_days', lastAllowed: codenamesWordsCalendar.LAST_DAY, startsOn: CODENAMES_WORDS_START },
  { key: 'conexiones', label: 'Conexiones', table: 'conexiones_days', lastAllowed: conexionesCalendar.LAST_DAY },
  { key: 'darts501', label: 'Darts 501', table: 'darts501_days', lastAllowed: darts501Calendar.LAST_DAY },
  { key: 'dato-falso', label: 'Dato Falso', table: 'dato_falso_days', lastAllowed: datoFalsoCalendar.LAST_DAY },
  { key: 'draft', label: 'Football Draft', table: 'draft_days', lastAllowed: draftCalendar.LAST_DAY },
  { key: 'football-race', label: 'Football Race', table: 'football_race_days', lastAllowed: footballRaceCalendar.LAST_DAY },
  { key: 'grid-daily', label: 'Tic Tac Toe daily', table: 'grid_daily_days', lastAllowed: gridDailyCalendar.LAST_DAY },
  { key: 'minuto', label: 'Minuto', table: 'minuto_days', lastAllowed: minutoCalendar.LAST_DAY },
  { key: 'name-chain', label: 'Name Chain', table: 'name_chain_days', lastAllowed: nameChainCalendar.LAST_DAY },
  { key: 'pistas', label: 'Pistas', table: 'pistas_days', lastAllowed: pistasCalendar.LAST_DAY },
  { key: 'shared-player', label: 'Shared Player', table: 'shared_player_days', lastAllowed: sharedPlayerCalendar.LAST_DAY },
  { key: 'sky-shot', label: 'Sky Shot', table: 'sky_shot_days', lastAllowed: skyShotCalendar.LAST_DAY, startsOn: SKY_SHOT_START },
  { key: 'tenable', label: 'Tenable', table: 'tenable_days', lastAllowed: tenableCalendar.LAST_DAY },
  { key: 'ultimo', label: 'Último', table: 'ultimo_days', lastAllowed: ultimoCalendar.LAST_DAY },
  ...newGames.map((g) => ({ key: g.key, label: g.name, table: g.days, lastAllowed: OPEN, startsOn: g.starts })),
];

/** SQL for a days table's rows that are not a day yet: a Tic Tac Toe board that is only reserved is not played (the game leaves it out). */
export const notPlayable = (key: string): string => (key === 'grid-daily' ? ` AND NOT (board ? 'reserved')` : '');

const DAY_MS = 86_400_000;
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);

export interface RunwayRow {
  key: string;
  label: string;
  /** End of the unbroken run of stored days from today (a missing day ends it); null when today has no board. */
  storedThrough: string | null;
  /** Last day the game's code allows; null = open-ended. */
  calendarEnds: string | null;
  /** The last day players get a new board: the earlier of the two. */
  endsOn: string | null;
  /** Days after today that still have a board. */
  daysLeft: number;
  /** What stops it first: 'content' (store more days) or 'calendar' (the fixed end in code must be lifted too). */
  limitedBy: 'content' | 'calendar' | 'both';
  /** A game whose days are built from a question library (Sky Shot): the library and its builder. */
  library?: { unused: number; daysInLibrary: number; drafts: number; builder: { running: boolean; doing: string; seenAt: string; usage: Record<string, { calls: number; dollars: number }> } | null; request: { state: string; questions: number; made: number } | null; href: string; liveCheck: LiveCheck };
}

/** Pure: one runway row from what is stored and what the calendar allows. */
export function runwayRow(game: { key: string; label: string; lastAllowed: string }, storedThrough: string | null, today: string): RunwayRow {
  const calendarEnds = game.lastAllowed >= OPEN ? null : game.lastAllowed;
  const endsOn = storedThrough === null ? null : calendarEnds !== null && calendarEnds < storedThrough ? calendarEnds : storedThrough;
  const daysLeft = endsOn === null ? 0 : Math.max(0, daysBetween(today, endsOn));
  const limitedBy = calendarEnds === null || storedThrough === null ? 'content' : calendarEnds === storedThrough ? 'both' : calendarEnds < storedThrough ? 'calendar' : 'content';
  return { key: game.key, label: game.label, storedThrough, calendarEnds, endsOn, daysLeft, limitedBy };
}

/** The builder's model calls today, as it reported them; anything else it wrote there is left out. */
function usageOf(value: unknown): Record<string, { calls: number; dollars: number }> {
  if (!value || typeof value !== 'object') return {};
  return Object.fromEntries(Object.entries(value as Record<string, { calls?: unknown; dollars?: unknown }>)
    .filter(([, v]) => v && typeof v.calls === 'number')
    .map(([model, v]) => [model.slice(0, 40), { calls: v.calls as number, dollars: typeof v.dollars === 'number' ? v.dollars : 0 }]));
}

/** The question library Sky Shot's days are built from, and its builder. */
export async function skyShotLibrary(db: typeof sql, now: Date): Promise<NonNullable<RunwayRow['library']>> {
  const view = await builderView(db, now);
  return {
    unused: view.unused, daysInLibrary: view.daysInLibrary, drafts: view.drafts, href: '/hq/content/sky-shot', liveCheck: view.liveCheck,
    builder: view.status && { running: view.status.running, doing: view.status.doing, seenAt: view.status.seenAt, usage: usageOf(view.status.detail.usage) },
    request: view.request && (view.request.state === 'waiting' || view.request.state === 'working') ? { state: view.request.state, questions: view.request.questions, made: view.request.made } : null,
  };
}

/**
 * `db`: a transaction to read in (the Day Builder checks the runway again under its lock). `library: false`: only the days,
 * without counting the Sky Shot questions left, for whoever asks once per game and day.
 */
export async function dailyRunway(now: Date = new Date(), db: typeof sql = sql, { library = true }: { library?: boolean } = {}): Promise<RunwayRow[]> {
  const today = releaseDay(now);
  const present = new Set(
    (await db<Array<{ table_name: string }>>`
      SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ANY(${DAILY_GAMES.map((g) => g.table)})`).map((r) => r.table_name),
  );
  const games = DAILY_GAMES.filter((g) => present.has(g.table));
  const covered = new Map<string, string | null>();
  if (games.length > 0) {
    // One statement for every game (table names come from the fixed list above, never from input). Per game:
    // the end of the unbroken run of stored days starting today, so a missing day ends the runway there
    // even when later days are stored.
    const parts = games.map(
      (g) => {
        const from = g.startsOn && g.startsOn > today ? `'${g.startsOn}'::date` : g.today ? `'${g.today(now)}'::date` : '$1::date';
        return `SELECT '${g.key}' AS key, (SELECT max(day)::text FROM (SELECT day, row_number() OVER (ORDER BY day) AS rn FROM public.${g.table} WHERE day >= ${from}${notPlayable(g.key)}) d WHERE day = ${from} + (rn - 1)::int) AS last`;
      },
    );
    for (const r of await db.unsafe<Array<{ key: string; last: string | null }>>(parts.join(' UNION ALL '), [today])) covered.set(r.key, r.last);
  }
  const rows = DAILY_GAMES.map((g) => runwayRow(g, covered.get(g.key) ?? null, g.today?.(now) ?? today));
  const sky = rows.find((r) => r.key === 'sky-shot');
  if (library && sky && present.has('sky_shot_days')) sky.library = await skyShotLibrary(db, now);
  return rows.sort((a, b) => a.daysLeft - b.daysLeft || a.label.localeCompare(b.label));
}
