import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { auction2StateStore } from '../auction/v2/auction2-state.store.js';
import { releaseDay } from '../daily/daily.calendar.js';
import type { DailyPlayer } from '../daily/daily.repo.js';
import { darts501DailyService } from '../darts501-daily/darts501-daily.service.js';
import { normalizeTyped } from '../footballers/footballers.text.js';
import { countrySquare, gridDailyCountries, gridDailyService } from '../grid-daily/grid-daily.countries.js';
import { nameChainDailyService } from '../name-chain-daily/name-chain-daily.service.js';
import { newGameKeys } from '../games/new-games.js';
import { codeOf } from '../new-games/new-games.code.js';
import { drawnCard } from '../room/games/football-treble/football-treble.room.js';
import { roomService } from '../room/room.service.js';
import { footballRaceCountries } from '../football-race/football-race.countries.js';
import { homePairOf, sharedPlayerDailyService } from '../shared-player-daily/shared-player-daily.countries.js';
import { tenableCountries, tenableDailyService } from '../tenable-daily/tenable-daily.countries.js';
import { countryItemId } from '../harness/harness.days.out.js';
import { NO_ITEM, type GameReportBody } from './game-reports.schemas.js';

/** An item as HQ files it: the shelf and the id on it (harness.game-shelves.ts). */
export interface ReportedItem { game: string; shelf: string; itemId: string; version: string | null }
/**
 * `item` null: played by the reporter, but nothing HQ keeps as one item (a draft, a race), or its match content is gone.
 * `subject`: what it was about in words, or as the two clues, where the game can say.
 */
export type Resolved = {
  item: ReportedItem | null; subject?: string | null;
  /** "I was right" about a name nobody can say was refused: not one for the answer check. */
  unproven?: boolean;
  /** The refused name as the game got it. */
  typed?: string;
  /** "I was right": the game was asked just now, and says that it refused this name to this player there. */
  checked?: boolean;
};

export type Report = Pick<GameReportBody, 'game' | 'place' | 'context' | 'round' | 'ref' | 'kind' | 'typed'>;

/** The games with a day of parts, each asked by itself: part i is round i (in Codenames: the board of a language). */
const DAYS_BY_PART = new Set(['buscaminas', 'minuto', 'pistas', 'dato-falso', 'shared-player', 'codenames', ...newGameKeys]);
/** A day that is one puzzle. HQ keeps what is said of it at its first part. */
const DAYS_WHOLE = new Set(['tenable', 'darts501', 'conexiones']);
/** Drawn from records, with no text of its own that could be wrong: kept with its day only. */
const DAYS_DRAWN = new Set(['draft', 'football-race', 'name-chain', 'grid-daily', 'ultimo']);

/** The room games whose rounds come from the duels' pool. */
const DUEL_POOL = new Set(['pistas', 'minuto', 'buscaminas', 'ultimo']);
/** Room games whose items HQ has on no shelf of questions, or where a round is not one item. */
const NO_SHELF = new Set(['football-race', 'draft', 'name-chain', 'codenames', 'career-path', 'countdown']);

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const NOTHING: Resolved = { item: null };
const itemOf = (game: string, shelf: string, itemId: string | null | undefined, version: string | null = null): Resolved => (itemId ? { item: { game, shelf, itemId, version } } : NOTHING);

/** Who owns a run, a session or an attempt. */
const ownedBy = (player: DailyPlayer) => (player.kind === 'member' ? sql`user_id = ${player.userId}::uuid` : sql`guest_id = ${player.guestId}::uuid`);
/** Draft keeps the runs of each of its versions apart. */
const RUNS_OF: Readonly<Record<string, readonly string[]>> = { draft: ['draft_runs_budget', 'draft_runs_classic', 'draft_runs_knowledge'] };

type State = Record<string, unknown>;
interface Run { version: string; state: State; done: boolean }
/** The reporter's own run of a day that is out, or null. (Draft: the one that got furthest.) */
async function runOf(game: string, day: string, player: DailyPlayer): Promise<Run | null> {
  if (day > releaseDay(new Date())) return null;
  let found: Run | null = null;
  for (const table of RUNS_OF[game] ?? [`${game.replaceAll('-', '_')}_runs`]) {
    const [run] = await sql<Run[]>`SELECT content_version::text AS version, coalesce(state, '{}'::jsonb) AS state, done FROM ${sql(table)} WHERE day = ${day}::date AND ${ownedBy(player)} LIMIT 1`;
    if (run && (!found || roundsOfRun(game, run) > 0)) found = run;
  }
  return found;
}

const sizeOf = (value: unknown): number => (Array.isArray(value) ? value.length : 0);
/** Pure: how many rounds of a daily run were in front of the player; a game that is one puzzle has one, once it was begun. */
export function roundsOfRun(game: string, { state, done }: Pick<Run, 'state' | 'done'>): number {
  const code = codeOf(game);
  if (code) return code.seen(state);
  const begun = (yes: boolean) => (yes || done ? 1 : 0);
  switch (game) {
    case 'tenable': case 'darts501': return begun(Number(state.k ?? 0) > 0);
    case 'conexiones': return begun(typeof state.t0 === 'number');
    case 'codenames': return begun(sizeOf(state.flips) > 0);
    // Its nine squares are shown together.
    case 'grid-daily': return begun(typeof state.t0 === 'number') * 9;
    case 'draft': return begun((Array.isArray(state.picks) && state.picks.some(Boolean)) || state.phase === 'result');
    case 'name-chain': return sizeOf(state.n) + (state.open === true ? 1 : 0);
    // Each round has a result. One that is open has been shown, and one that ran out is stored with the next move only.
    default: return sizeOf(state.res) + (state.open === true ? 1 : 0);
  }
}

/** What the older "I was right" buttons ask before they keep a name: null when the game takes it, or it was not refused there. */
const REFUSED_DAILY: Readonly<Record<string, (player: DailyPlayer, day: string, round: number | undefined, typed: string) => Promise<{ refusal: { subject: string | null } } | null>>> = {
  tenable: (player, day, _round, typed) => tenableDailyService.refused(player, day, typed, true),
  darts501: (player, day, _round, typed) => darts501DailyService.refused(player, day, typed, true),
  'name-chain': (player, day, _round, typed) => nameChainDailyService.refused(player, day, typed),
  'shared-player': async (player, day, round, typed) => (round === undefined ? null : sharedPlayerDailyService.refused(player, day, round, typed)),
  'grid-daily': async (player, day, round, typed) => (round === undefined ? null : gridDailyService.refused(player, { day, cellIndex: round, text: typed })),
};
const ASKS_ROUND = new Set(['shared-player', 'grid-daily']);

async function daily({ game, context: day, round, kind, typed }: Report, player: DailyPlayer): Promise<Resolved | null> {
  if (game !== 'sky-shot' && !DAYS_BY_PART.has(game) && !DAYS_WHOLE.has(game) && !DAYS_DRAWN.has(game)) return null;
  const run = await runOf(game, day, player);
  if (!run) return null;
  const shown = roundsOfRun(game, run);
  // Where a day is one puzzle, or a language's board, the number of the round says nothing.
  if (shown === 0 || (round !== undefined && round >= shown && !DAYS_WHOLE.has(game) && game !== 'codenames')) return null;
  if (kind === 'answer_right' && round === undefined && ASKS_ROUND.has(game)) return { ...NOTHING, unproven: true };
  const refused = kind === 'answer_right' ? REFUSED_DAILY[game] : undefined;
  const claim = refused ? await refused(player, day, round, typed ?? '') : undefined;
  if (claim === null) return null;
  // A pair of the player's country is an item of its own, and the report says which clubs it is about. A refused answer goes by the
  // clubs alone: the check of those knows only the places of the world's day.
  const home = game === 'shared-player' && round !== undefined ? await homePairOf(player, day, round, run.version) : null;
  // (One of a world's day that was changed since stands nowhere as an item any more: the clubs say what it was. So does one of a country's day that cannot be read, without them.)
  if (home) return { ...(kind === 'answer_right' ? NOTHING : home.own ? itemOf(game, 'days', countryItemId({ market: home.market, day }, round!), run.version) : ofCountry(game, home.market, day, round)), subject: home.clubs ?? claim?.refusal.subject ?? null, checked: claim !== undefined };
  // HQ keeps no race as an item: the report says at least whose race it was.
  const race = game === 'football-race' ? await footballRaceCountries.begun(player, day) : null;
  if (race) return { ...ofCountry(game, race, day, round), subject: `The race of ${race.toUpperCase()} of ${day}` };
  // Nor a board of Tic Tac Toe.
  const board = game === 'grid-daily' && kind !== 'answer_right' ? await gridDailyCountries.begun(player, day) : null;
  if (board) return { ...ofCountry(game, board, day, round), subject: (round !== undefined && await countrySquare(board, day, round, run.version).catch(() => null)) || `The board of ${board.toUpperCase()} of ${day}` };
  // A country's own list is an item of its own too.
  const market = game === 'tenable' ? await tenableCountries.begun(player, day) : null;
  if (market) return { ...(kind === 'answer_right' ? NOTHING : itemOf(game, 'days', countryItemId({ market, day }, 0), run.version)), subject: claim?.refusal.subject ?? `The list of ${market.toUpperCase()} of ${day}`, checked: claim !== undefined };
  return { ...await dayItem(game, day, round, run), subject: claim?.refusal.subject ?? null, checked: claim !== undefined };
}

/** What HQ keeps as no item is told apart by its country all the same: two countries' boards of one day are two things to read. */
const ofCountry = (game: string, market: string, day: string, round: number | undefined): Resolved => itemOf(game, NO_ITEM, `daily:${day}:${market}${round === undefined ? '' : `:${round}`}`);

async function dayItem(game: string, day: string, round: number | undefined, run: Run): Promise<Resolved> {
  if (DAYS_DRAWN.has(game)) return NOTHING;
  if (game === 'sky-shot') {
    const [row] = await sql<Array<{ id: string | null }>>`SELECT prompts -> 'prompts' -> ${round ?? -1}::int ->> 'id' AS id FROM sky_shot_days WHERE day = ${day}::date`;
    return itemOf(game, 'sky', round === undefined ? null : row?.id, run.version);
  }
  if (DAYS_WHOLE.has(game)) return itemOf(game, 'days', `${day}:0`, run.version);
  if (game === 'codenames') return itemOf(game, 'days', await codenamesBoard(day, typeof run.state.lang === 'string' ? run.state.lang : null), run.version);
  return itemOf(game, 'days', round === undefined ? null : `${day}:${round}`, run.version);
}

/** A Codenames day has a board per language, and HQ counts those as its parts: the one the reporter played. */
async function codenamesBoard(day: string, lang: string | null): Promise<string | null> {
  const [row] = await sql<Array<{ languages: string[] }>>`SELECT ARRAY(SELECT jsonb_object_keys(boards)) AS languages FROM codenames_word_days WHERE day = ${day}::date`;
  const part = [lang ?? 'en', 'en'].map((l) => row?.languages.indexOf(l) ?? -1).find((i) => i >= 0);
  return part === undefined ? null : `${day}:${part}`;
}

/** The account a player sits in a room or a duel with: guests have one of their own. */
const seated = (player: DailyPlayer) => (player.kind === 'member' ? sql`${player.userId}::uuid` : sql`(SELECT guest_user_id FROM guest_journeys WHERE guest_id = ${player.guestId}::uuid)`);

const roomItem = (game: string, itemId: string | undefined): Resolved => {
  if (!itemId || NO_SHELF.has(game)) return NOTHING;
  const pool = game.replaceAll('-', '_');
  if (game === 'zone-match') return itemOf(game, 'kickoff', itemId);
  return DUEL_POOL.has(game) ? itemOf('duels', 'duel', `${pool}:${itemId}`) : itemOf(game, 'room', `${pool}:${itemId}`);
};

const isObject = (value: unknown): value is State => typeof value === 'object' && value !== null && !Array.isArray(value);
/** Pure: the game's own state, out of what the shared kits (computer players, a duel in a room) put around it. */
function gameState(state: unknown): State | null {
  let s = isObject(state) ? state : null;
  while (s && (isObject(s.game) || isObject(s.inner))) s = (isObject(s.game) ? s.game : s.inner) as State;
  return s;
}
/** Pure: how many rounds of a match were in front of its players, from whichever field its game keeps them in; null when it keeps none. */
export function roundsOfMatch(state: unknown): number | null {
  const s = gameState(state);
  const settled = [s?.results, s?.closed].find(Array.isArray);
  if (settled) return settled.length;
  const at = [s?.leg, s?.list, s?.board, s?.round].find((n) => typeof n === 'number');
  return typeof at === 'number' ? at + 1 : null;
}

// Draft has no pool ID per round. Only a final, unmasked pick from this match can identify a player.
export function draftPick(state: unknown, ref: string) {
  const s = gameState(state);
  if (s?.phase !== 'over' || !Array.isArray(s.picks)) return null;
  for (const row of s.picks) {
    if (!Array.isArray(row)) continue;
    for (const pick of row) {
      if (!isObject(pick) || pick.academy || !isObject(pick.player)) continue;
      const p = pick.player;
      if (p.id === ref && typeof p.name === 'string' && p.name.trim()) return { name: p.name, club: typeof pick.club === 'string' ? pick.club : '', season: typeof pick.season === 'string' ? pick.season : '', position: typeof p.pos === 'string' ? p.pos : '' };
    }
  }
  return null;
}

/** Pure: every final, unmasked pick of a finished Draft match, by its player's id and name. */
export function draftPicks(state: unknown): Array<{ id: string; name: string }> {
  const s = gameState(state);
  if (s?.phase !== 'over' || !Array.isArray(s.picks)) return [];
  return s.picks.flatMap((row) => (Array.isArray(row) ? row : []))
    .flatMap((pick) => (isObject(pick) && !pick.academy && isObject(pick.player) && typeof pick.player.id === 'string' && typeof pick.player.name === 'string' && pick.player.name.trim()
      ? [{ id: pick.player.id, name: pick.player.name }] : []));
}

/** Rooms whose engine can say what a name it refused was about. */
const REFUSED_ROOM = new Set(['tenable', 'darts501', 'shared-player', 'name-chain']);

async function match(report: Report, player: DailyPlayer): Promise<Resolved | null> {
  const { game, place, context, round, ref, kind, typed } = report;
  const pool = game.replaceAll('-', '_');
  const [row] = place === 'room'
    ? await sql<Array<{ me: string; items: string[] | null; state: unknown }>>`
      SELECT s.user_id AS me, m.state, c.item_ids AS items FROM room_matches m JOIN room_seats s ON s.match_id = m.id LEFT JOIN room_match_content c ON c.match_id = m.id
       WHERE m.id = ${context}::uuid AND m.game = ${pool} AND s.user_id = ${seated(player)}`
    : await sql<Array<{ me: string; items: string[] | null; state: unknown }>>`
      SELECT s.user_id AS me, m.state, c.item_ids AS items FROM duel_matches m JOIN duel_participants s ON s.match_id = m.id LEFT JOIN duel_match_content c ON c.match_id = m.id
       WHERE m.id = ${context}::uuid AND m.game = ${pool} AND s.user_id = ${seated(player)}`;
  if (!row) return null;
  if (game === 'zone-match') return kickOff(row, ref);
  if (game === 'draft' && place === 'room' && ref && (await sql`SELECT 1 FROM harness.policies WHERE key = 'reports.evidence' AND value = 'true'::jsonb`).length) {
    const pick = draftPick(row.state, ref);
    return pick && round === undefined ? { ...itemOf(game, 'picks', context + ':' + ref), subject: pick.name } : null;
  }
  if (game === 'football-treble') return treble(context, row, ref);
  const shown = roundsOfMatch(row.state);
  if (round !== undefined && ((shown !== null && round >= shown) || (row.items !== null && !NO_SHELF.has(game) && round >= row.items.length))) return null;
  let subject: string | null = null, checked = false;
  if (kind === 'answer_right' && place === 'room' && REFUSED_ROOM.has(game)) {
    if (round === undefined || row.items === null || row.state === null) return { ...NOTHING, unproven: true };
    try {
      const refusal = await roomService.refusal(context, row.me, round, typed ?? '');
      if (!refusal) return null;
      subject = refusal.subject;
      checked = true;
    } catch (err) {
      logger.warn({ err, game }, 'A reported answer was not looked up');
      return { ...(shown === null ? NOTHING : roomItem(game, row.items[round])), unproven: true };
    }
  }
  return { ...(shown === null || round === undefined ? NOTHING : roomItem(game, row.items?.[round])), subject, checked };
}

/** Kick Off is dealt far more than it asks, so the browser says which one it saw: one that was asked in this match. */
function kickOff({ items, state }: { items: string[] | null; state: unknown }, ref: string | undefined): Resolved | null {
  if (ref === undefined || items === null) return NOTHING;
  if (!items.includes(ref)) return null;
  const at = gameState(state)?.match;
  if (!isObject(at)) return NOTHING;
  return [at.usedQuestionIds, at.usedNumericIds].some((ids) => Array.isArray(ids) && ids.includes(ref)) ? roomItem('zone-match', ref) : null;
}

/** Football Treble: its questions are the bank's, under names of this match only (c3, s12). One that was drawn in it. */
async function treble(matchId: string, { items, state }: { items: string[] | null; state: unknown }, ref: string | undefined): Promise<Resolved | null> {
  const board = gameState(state);
  if (ref === undefined || items === null || !board) return NOTHING;
  const [row] = await sql<Array<{ content: unknown }>>`SELECT content FROM room_match_content WHERE match_id = ${matchId}::uuid`;
  const at = drawnCard(board, row?.content, ref);
  return at === null ? null : bankItem(items[at]);
}

/** Online Tic Tac Toe: `round` is the square, and its item is the two clues that cross there. */
async function footballGrid({ context, round, kind, typed }: Report, player: DailyPlayer): Promise<Resolved | null> {
  const [row] = await sql<Array<{ me: string; board: string; version: string; row_label: string | null; column_label: string | null; row_key: string | null; column_key: string | null }>>`
    SELECT p.user_id AS me, m.board_id AS board, m.content_release_id::text AS version, r.label_en AS row_label, c.label_en AS column_label, r.criterion_key AS row_key, c.criterion_key AS column_key
      FROM football_grid_matches m JOIN football_grid_participants p ON p.match_id = m.match_id JOIN football_grid_boards b ON b.id = m.board_id
      LEFT JOIN football_grid_criteria r ON r.id = b.row_criteria[${round ?? -1}::int / 3 + 1] AND ${round !== undefined}
      LEFT JOIN football_grid_criteria c ON c.id = b.column_criteria[${round ?? -1}::int % 3 + 1] AND ${round !== undefined}
     WHERE m.match_id = ${context}::uuid AND p.user_id = ${seated(player)}`;
  if (!row || (round !== undefined && round > 8)) return null;
  let sent: string | undefined;
  if (kind === 'answer_right') {
    // As its own button: only a name the game refused to this player there, and that nobody placed there after all.
    const tried = await sql<Array<{ refused: boolean; typed: string }>>`
      SELECT outcome IN ('wrong', 'ambiguous') AS refused, coalesce(submitted_text, '') AS typed FROM football_grid_attempts
       WHERE match_id = ${context}::uuid AND (actor_user_id = ${row.me} OR outcome = 'correct') AND (${round ?? null}::int IS NULL OR cell_index = ${round ?? null}::int)`;
    const said = tried.filter((t) => normalizeTyped(t.typed) === normalizeTyped(typed ?? ''));
    sent = said.find((t) => t.refused)?.typed;
    if (!sent || said.some((t) => !t.refused)) return null;
  }
  if (!row.row_label || !row.column_label) return { ...NOTHING, typed: sent, checked: sent !== undefined };
  return { typed: sent, checked: sent !== undefined, ...itemOf('football-grid', 'boards', `${row.board}:${round}`, row.version), subject: kind === 'answer_right' ? `${row.row_key}|${row.column_key}` : `${row.row_label} × ${row.column_label}` };
}

/** Party Quiz runs on the old match tables, with questions of the bank. */
async function partyQuiz({ context, round }: Report, player: DailyPlayer): Promise<Resolved | null> {
  const [row] = await sql<Array<{ id: string | null }>>`
    SELECT q.question_id AS id FROM matches m JOIN match_players p ON p.match_id = m.id LEFT JOIN match_questions q ON q.match_id = m.id AND q.q_index = ${round ?? -1}::int AND q.shown_at IS NOT NULL
     WHERE m.id = ${context}::uuid AND m.game_variant = 'friendly_party_quiz' AND p.user_id = ${seated(player)}`;
  if (!row || (round !== undefined && !row.id)) return null;
  return bankItem(row.id);
}

/** Auction: the table names its footballers to the players anyway. Only one of a table the reporter sat at. */
async function auction({ context, ref }: Report, player: DailyPlayer): Promise<Resolved | null> {
  const [saved] = await sql<Array<{ has: boolean }>>`
    SELECT coalesce(jsonb_path_exists(m.state_payload, '$.seats[*].squad.*[*] ? (@.id == $id)', jsonb_build_object('id', ${ref ?? null}::text)), false) AS has
      FROM matches m JOIN match_players p ON p.match_id = m.id WHERE m.id = ${context}::uuid AND m.mode = 'auction' AND p.user_id = ${seated(player)}`;
  const has = saved ? saved.has : await atTable(context, ref, player);
  if (has === null || (ref !== undefined && !has)) return null;
  // One signed in the January window plays under his own id with a word before it.
  const id = ref?.replace(/^transfer:/, '') ?? '';
  if (!UUID.test(id)) return NOTHING;
  const [row] = await sql<Array<{ id: string }>>`SELECT football_player_id AS id FROM auction_pack_cards WHERE football_player_id = ${id}::uuid LIMIT 1`;
  return itemOf('auction', 'packs', row?.id);
}
/** A table is saved a moment after its result is on screen; until then its live state knows. Null: not at this table. */
async function atTable(matchId: string, ref: string | undefined, player: DailyPlayer): Promise<boolean | null> {
  const state = await auction2StateStore.load(matchId).catch(() => null);
  if (state?.phase !== 'finished') return null;
  const [me] = await sql<Array<{ id: string | null }>>`SELECT ${seated(player)} AS id`;
  if (!me?.id || !state.seats.some((s) => s.userId === me.id)) return null;
  return state.seats.some((s) => Object.values(s.team.slots).flat().some((f) => f.id === ref));
}

/** The bank's questions are filed by what they are, not by the game that asked them. */
async function bankItem(questionId: string | null | undefined): Promise<Resolved> {
  if (!questionId || !UUID.test(questionId)) return NOTHING;
  const [q] = await sql<Array<{ type: string; version: string }>>`SELECT type, extract(epoch FROM updated_at)::bigint::text AS version FROM questions WHERE id = ${questionId}::uuid`;
  if (!q) return NOTHING;
  return q.type === 'mcq_single' ? itemOf('ranked', 'bank', questionId, q.version) : itemOf('daily-challenges', 'types', questionId, q.version);
}

async function solo({ game, context, round, ref, kind }: Report, player: DailyPlayer): Promise<Resolved | null> {
  const own = ownedBy(player);
  if (game === 'daily-challenges') {
    const [row] = await sql<Array<{ id: string | null; at: number }>>`SELECT items -> ${round ?? 0}::int ->> 'id' AS id, current_index AS at FROM daily_challenge_attempts WHERE id = ${context}::uuid AND ${own}`;
    if (!row || (round ?? 0) > row.at) return null;
    return bankItem(round === undefined ? null : row.id);
  }
  if (game === 'guess-the-goal') {
    const [row] = await sql<Array<{ id: string }>>`SELECT goal_id AS id FROM guess_the_goal_sessions WHERE id = ${context}::uuid AND ${own} AND (state <> 'active' OR ${kind !== 'answer_right'})`;
    return row ? itemOf(game, 'goals', row.id) : null;
  }
  if (player.kind !== 'member') return null;
  if (game === 'free-kicks') {
    // An attack asks several questions, so the browser says which one it saw.
    const [row] = await sql<Array<{ ids: string[] }>>`
      SELECT ARRAY(SELECT DISTINCT e.question_id::text FROM free_kicks_events e WHERE e.round_id = r.id AND e.question_id IS NOT NULL AND (${round ?? null}::int IS NULL OR e.attack = ${round ?? null}::int)) AS ids
        FROM free_kicks_rounds r WHERE r.id = ${context}::uuid AND ${own}`;
    if (!row || (round !== undefined && row.ids.length === 0)) return null;
    if (ref !== undefined) return row.ids.includes(ref) ? bankItem(ref) : null;
    return row.ids.length === 1 ? bankItem(row.ids[0]) : NOTHING;
  }
  if (game === 'squad-spin') {
    // Its own count of spins starts at one.
    const [row] = await sql<Array<{ id: string | null }>>`
      SELECT CASE WHEN ${round === undefined} THEN r.combo_id ELSE
               (SELECT e.combo_id FROM squad_spin_events e WHERE e.round_id = r.id AND e.spin_index = ${(round ?? -1) + 1} AND e.combo_id IS NOT NULL ORDER BY e.id DESC LIMIT 1) END AS id
        FROM squad_spin_rounds r WHERE r.id = ${context}::uuid AND ${own}`;
    return !row || (round !== undefined && !row.id) ? null : itemOf(game, 'spins', row.id);
  }
  return null;
}

const MATCHES: Readonly<Record<string, typeof auction>> = { auction, 'football-grid': footballGrid, 'party-quiz': partyQuiz };
const SOLO_GAMES = ['daily-challenges', 'guess-the-goal', 'free-kicks', 'squad-spin'] as const;
/** The games a report can be followed to, by where they are played. A room or a duel is found by its own row, whatever game it is. */
export const REPORTS_REACH = { daily: new Set(['sky-shot', ...DAYS_BY_PART, ...DAYS_WHOLE, ...DAYS_DRAWN]), match: new Set(Object.keys(MATCHES)), solo: new Set<string>(SOLO_GAMES) } as const;

/**
 * What a report is about, found from what the reporter played. Null: they did not play it, did not get that far, there is
 * no such thing, or the answer was not refused. Whatever else cannot be named is still kept, with its match or day.
 */
export async function resolveReported(report: Report, player: DailyPlayer): Promise<Resolved | null> {
  if (report.place === 'match') return MATCHES[report.game]?.(report, player) ?? null;
  if (report.place === 'daily') return daily(report, player);
  if (report.place === 'room' || report.place === 'duel') return match(report, player);
  return solo(report, player);
}
