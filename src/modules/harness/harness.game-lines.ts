import { DUEL_GAMES } from '../duel/duel.types.js';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { NotFoundError } from '../../core/errors.js';
import { getRedisClient } from '../../realtime/redis.js';
import { snapshotCache, ttlCache, type SnapshotStore } from '../hq/hq.cache.js';
import { contentMap, listedGames, type ContentGame } from './harness.content-map.js';
import { contentFlow, INPUTS, MAKERS, makerView, ROUTES, routesNow, type FlowMakerView, type FlowParts, type FlowStep } from './harness.flow.js';
import { CARDS_LOW_DAYS } from './harness.days.cards.js';
import { coverage, READ_GAMES, type Coverage } from './harness.days.readers.js';
import { gameNeeds, refusedLately, type Need, type RefusedLately } from './harness.game-checks.js';
import { GAMES, SAME_AS, shownAs, type GameGroup, type GameState } from './harness.games.js';
import { GAME_SHELVES, SHELVES, shelfWords, whyFailed, type ShelfDef, type ShelfGroup, type ShelfKey, type ShelfPage, type ShelfQuery } from './harness.game-shelves.js';
import { notImportedDraftRaw, notImportedItemRaw } from './harness.import-origin.js';
import { makerIsOn } from './harness.maker-switches.js';
import { qualityReader, type GameQuality } from './harness.quality.js';
import { READ_PLACES } from './harness.quality-rules.js';
import { gameRecipe, STEP_WORDS, type GameRecipe } from './harness.recipes.js';
import { DAILY_GAMES, notPlayable } from './harness.runway.js';
import { repeatsSay, seenBefore, tooMany, type Repeats } from './harness.seen-before.js';

// HQ → Content → Live map → Each game: for every game, who makes what it asks, whether that is running or stuck and
// why, how much was made lately, and everything there is, by category or kind, with the right answers.

/** ok: works by itself. working: at this minute. hand: only a person makes it. short: it runs out soon. stuck: work waits and cannot go on. off: switched off. waste: made for a game nobody can play. */
export type LineTone = 'working' | 'ok' | 'quiet' | 'hand' | 'short' | 'stuck' | 'off' | 'waste';
export interface LineStatus { tone: LineTone; label: string; says: string }

/** A step of a game's line, with what stops it. */
export interface LineStep extends FlowStep {
  /** Work waits here and cannot go on, in plain words; empty when it moves. */
  stuck: string;
  /** What it is told to do, in plain words. */
  does: string;
}
export interface GameMaker extends Omit<FlowMakerView, 'steps' | 'stores'> { steps: LineStep[]; /** What it reads, by name. */ reads: string[] }

export interface GameLine {
  key: string;
  name: string;
  group: GameGroup;
  state: GameState;
  /** What one unit of it is, in a few words. */
  content: string;
  how: string;
  status: LineStatus;
  makers: GameMaker[];
  /** What is counted: a question, a day, a board. */
  unit: [string, string];
  /** How many were added on each of the last 14 days, oldest first, in Georgia. */
  made: Array<{ day: string; n: number }>;
  /** Of those, how many HQ's own agents made. Null when it cannot be told apart. */
  byAgents: number | null;
  stock: number;
  /** Of the stock, what players can get, for a game where labels and rules take some out. Null: the same, or not known. */
  playable: number | null;
  groups: number;
  groupWord: [string, string];
  lastMadeAt: string | null;
  daysLeft: number | null;
  storedThrough: string | null;
  /** It plays the same questions as this game. */
  sameAs: string | null;
  /** What the Quality Reader said of what it has read of this game. Null: nothing read. */
  quality: GameQuality | null;
  /** The Quality Reader reads this game. */
  qualityRead: boolean;
  /** How often its players get something they already had. Null: not counted, or too few players. */
  repeats: Repeats | null;
  /** What every game needs to run without a person, and whether this one has it. */
  needs: Need[];
}
export interface GameLines { at: string; paused: boolean; games: GameLine[] }

export interface LineProblem { step: string; agentName: string; n: number; why: string }
export interface LineShelf { key: ShelfKey; title: string; group: [string, string]; item: [string, string]; href: string | null; search: boolean; groups: ShelfGroup[] }
export interface GameLineDetail extends GameLine {
  at: string;
  shelves: LineShelf[];
  problems: LineProblem[];
  recipe: GameRecipe;
  /** What a person sees first, so the page needs no second trip: the first page of this list and group. */
  first: { shelf: ShelfKey; group: string; page: ShelfPage } | null;
}

const DAYS = 14;
const DAY_MS = 86_400_000;
/** Content nobody makes by itself needs more warning than content that refills. */
export const SHORT_DAYS = { machine: 7, hand: 14 } as const;
const FULL_DAYS = 60;

// ── what is waiting and why ──

export interface Waiting { kind: string; game: string | null; n: number; error: string | null }
/** `lost`: its login no longer works, so nothing comes back by itself. */
export interface Seat { id: string; provider: string; blocked: boolean; lost: boolean; says: string | null }

/** Pure: when a seat is free again, as its own message says it; empty when the message names no time. */
export function seatFreeAt(message: string | null): string {
  const at = /try again (?:at|after) ([^\n]{4,60}?)\.?\s*$/i.exec((message ?? '').trim());
  return at ? at[1]!.replace(/(\d)(st|nd|rd|th),/, '$1,') : '';
}

/** Pure: why queued work of a step does not move. Empty when it is only waiting its turn. */
export function stuckBecause(waiting: readonly Waiting[], seats: ReadonlyMap<string, Seat>): string {
  const held = waiting.filter((w) => /waiting for an account/i.test(w.error ?? ''));
  const n = held.reduce((t, w) => t + w.n, 0);
  if (n === 0) return '';
  const text = held.map((w) => w.error ?? '').join(' ');
  const full = [...seats.values()].filter((s) => s.blocked && text.includes(s.id));
  const free = full.map((s) => seatFreeAt(s.says)).find(Boolean);
  const maker = full.some((s) => s.provider === 'codex') ? 'GPT' : full.length ? 'AI' : '';
  const work = n === 1 ? '1 piece of work waits' : `${n} pieces of work wait`;
  if (!maker) return `${work} for a free AI account`;
  const other = /writer.s own (?:model|make)/i.test(text) ? ' The other AI may not take over, because it wrote this itself.' : '';
  if (full.every((s) => s.lost)) return `${work}: the ${maker} account has lost its login. Somebody must log in again on the HQ server.${other}`;
  return `${work}: the ${maker} account has used up its limit${free ? ` until ${free}` : ''}.${other}`;
}

// ── the status ──

export interface StatusInput {
  state: GameState;
  makers: readonly GameMaker[];
  daysLeft: number | null;
  made: number;
  lastMadeAt: string | null;
  unit: [string, string];
  now: Date;
  /** Its days have no place in this database: the game's new version is not released. */
  missing?: boolean;
  repeats?: Repeats | null;
  /** Friend duels are played with its rounds. */
  inDuels?: boolean;
}

const ago = (at: string, now: Date): string => {
  const days = Math.floor((now.getTime() - Date.parse(at)) / DAY_MS);
  return days < 1 ? 'in the last 24 hours' : days === 1 ? 'yesterday' : `${days} days ago`;
};
const lastMade = (at: string | null, now: Date): string => (at ? `Last made ${ago(at, now)}` : 'Nothing made that we can see');
const lower = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);
const count = (n: number, [one, more]: [string, string]) => `${n.toLocaleString('en-US')} ${n === 1 ? one : more}`;

/** Pure: how a game's line is doing, the worst thing first. */
export function lineStatus({ state, makers, daysLeft, made, lastMadeAt, unit, now, missing = false, repeats = null, inDuels = false }: StatusInput): LineStatus {
  const steps = makers.flatMap((m) => m.steps);
  const running = steps.filter((s) => s.running > 0);
  const machines = makers.filter((m) => m.run !== 'person');
  const byHand = machines.length === 0;
  const open = steps.some((s) => s.running > 0 || s.queued > 0);
  // Off the Play page is not out of the game: duels with friends still ask what is made for it.
  if (state === 'retired' && inDuels && (open || made > 0)) return { tone: 'ok', label: 'For friend duels', says: `Off the Play page; friend duels still use it. ${lastMadeAt ? `Last new one ${ago(lastMadeAt, now)}` : `${count(made, unit)} in 14 days`}` };
  if (state === 'retired') {
    return open || made > 0
      ? { tone: 'waste', label: 'Made for nothing', says: `Players cannot open this game any more, but the agents still make it: ${count(made, unit)} in 14 days` }
      : { tone: 'off', label: 'Retired', says: 'Players cannot open this game and nothing is made for it' };
  }
  if (missing) return { tone: 'off', label: 'Not live yet', says: 'It is built, but its days are not on the live site yet' };
  const stuck = steps.find((s) => s.stuck);
  if (daysLeft !== null && daysLeft < SHORT_DAYS.machine) return { tone: 'short', label: 'Runs out soon', says: `${daysLeft === 0 ? 'No day is stored after today' : `${count(daysLeft, ['day', 'days'])} left`}${stuck ? `, and ${stuck.name.toLowerCase()} is stuck` : byHand ? ', and only a person can add more' : ''}` };
  if (stuck) return { tone: 'stuck', label: 'Stuck', says: `${stuck.name}: ${stuck.stuck}` };
  if (byHand && daysLeft !== null && daysLeft < SHORT_DAYS.hand) return { tone: 'short', label: 'Runs out soon', says: `${count(daysLeft, ['day', 'days'])} left, and only a person can add more` };
  if (repeats && tooMany(repeats)) return { tone: 'short', label: 'Repeats in matches', says: repeatsSay(repeats) };
  if (running.length || makers.some((m) => m.doing)) return { tone: 'working', label: 'Working now', says: running.length ? [...new Set(running.map((s) => `${s.agentName}: ${s.name.toLowerCase()}`))].join('. ') : makers.find((m) => m.doing)!.doing! };
  if (byHand) return { tone: 'hand', label: 'By hand', says: lastMade(lastMadeAt, now) };
  const left = daysLeft === null ? '' : `${count(daysLeft, ['day', 'days'])} ready`;
  // What only adds answers keeps no game going.
  const main = machines.some((m) => !m.onlyAnswers) ? machines.filter((m) => !m.onlyAnswers) : machines;
  if (main.every((m) => m.state === 'off')) return { tone: 'off', label: 'Switched off', says: [`${main.map((m) => m.name).join(' and ')} ${main.length > 1 ? 'make' : 'makes'} nothing for it`, left, lower(lastMade(lastMadeAt, now))].filter(Boolean).join('; ') };
  if (made > 0) return { tone: 'ok', label: 'Works', says: lastMadeAt ? `Last new one ${ago(lastMadeAt, now)}` : `${count(made, unit)} in 14 days` };
  if (daysLeft !== null && daysLeft >= FULL_DAYS) return { tone: 'ok', label: 'Full', says: `${left}, so there is nothing to add` };
  return { tone: 'quiet', label: 'Nothing new', says: `No new ${unit[1]} in 14 days${daysLeft !== null ? `, ${count(daysLeft, ['day', 'days'])} are ready` : ''}` };
}

// ── the counts ──

interface Counted { stock: number; groups: number; last: string | null; byDay: Map<string, number>; byAgents: number | null }
/** Where the count of a game is kept. A calendar game is counted in days. */
const COUNT_KEY: Readonly<Record<string, string>> = {
  ranked: 'bank', friendly: 'bank', 'party-quiz': 'bank', 'free-kicks': 'bank', 'weekend-league': 'bank', 'daily-challenges': 'types', 'partner-games': 'partner', 'zone-match': 'room:zone_match',
  'football-treble': 'men', aproximado: 'room:aproximado', duels: 'duel', 'football-grid': 'boards', auction: 'packs', 'squad-spin': 'spins', 'guess-the-goal': 'goals', orshabatoba: 'show', 'sky-shot': 'sky', ultimo: 'rounds:ultimo',
};
const countKey = (game: string) => COUNT_KEY[game] ?? `days:${game}`;

/** One row per place: what is live, in how many groups, and what was added on each of the last days. Read at most every ten minutes. */
export async function gameLineCounts(): Promise<Map<string, Counted>> {
  const columns = await sql<Array<{ t: string }>>`
    SELECT table_name AS t FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'created_at' AND table_name = ANY(${DAILY_GAMES.map((g) => g.table)})`;
  const dated = new Set(columns.map((c) => c.t));
  const day = (column: string) => `(${column} AT TIME ZONE 'Asia/Tbilisi')::date::text`;
  const recent = (column: string) => `${column} > now() - interval '${DAYS + 1} days'`;
  const place = (key: string, from: string, live: string, group: string, at = 'created_at', each = '*') => ({
    total: `SELECT ${key} AS key, count(${each})::int AS stock, count(DISTINCT ${group})::int AS groups, max(${at}) AS last FROM ${from} WHERE ${live} GROUP BY 1`,
    recent: `SELECT ${key} AS key, ${day(at)} AS day, count(${each})::int AS n FROM ${from} WHERE ${live} AND ${recent(at)} GROUP BY 1, 2`,
  });
  const places = [
    // A draft the Daily questions maker published counts on the day it went live, not the day it was written.
    place(`CASE WHEN type = 'mcq_single' THEN 'bank' ELSE 'types' END`, `(SELECT q.type, q.category_id, coalesce(d.published_at, q.created_at) AS created_at FROM questions q LEFT JOIN harness.type_drafts d ON d.question_id = q.id AND d.state = 'published' WHERE q.status = 'published' AND q.visibility = 'public') m`, 'true', `CASE WHEN type = 'mcq_single' THEN category_id::text ELSE type END`),
    place(`'partner'`, 'partner_content_pool', 'active', 'game_id', 'added_at'),
    place(`'room:' || game`, 'room_pool', `enabled AND game IN ('zone_match', 'aproximado')`, `coalesce(payload -> 'category' ->> 'id', payload ->> 'kind')`),
    place(`'duel'`, 'duel_pool', 'enabled', 'game'),
    place(`'boards'`, 'football_grid_boards', `release_id IN (SELECT id FROM football_grid_content_releases WHERE status = 'published')`, 'theme'),
    // A footballer counts once, on the day his first card was made: packs share him, and one that is put together again has new cards.
    place(`'packs'`, `(SELECT c.football_player_id AS man, c.pack_id, min(c.created_at) OVER (PARTITION BY c.football_player_id) AS created_at FROM auction_pack_cards c JOIN auction_packs p ON p.id = c.pack_id AND p.status = 'active') m`, 'true', 'pack_id', 'created_at', 'DISTINCT man'),
    place(`'men'`, `(SELECT l ->> 'id' AS league, p.created_at FROM room_pool p CROSS JOIN jsonb_array_elements(p.payload -> 'leagues') l WHERE p.game = 'football_treble' AND p.enabled) m`, 'true', 'league'),
    place(`'spins'`, 'squad_spin_combos', 'active', 'tier'),
    place(`'goals'`, 'goal_choreographies', `status = 'published'`, 'status'),
    place(`'show'`, 'wl_show_packs', `slug = 'orshabatoba'`, 'event_date', 'updated_at'),
    place(`'sky'`, 'sky_shot_questions', `status = 'ready'`, `content ->> 'kind'`),
    place(`'rounds:' || game`, 'harness.day_rounds', `status <> 'dropped'`, 'status'),
    // Table names come from the fixed list, never from input.
    ...DAILY_GAMES.filter((g) => dated.has(g.table)).map((g) => place(`'days:${g.key}'`, `public.${g.table}`, `true${notPlayable(g.key)}`, 'day')),
  ];
  const [totals, lately, agents, types] = [
    await sql.unsafe<Array<{ key: string; stock: number; groups: number; last: Date | null }>>(places.map((p) => p.total).join(' UNION ALL ')),
    await sql.unsafe<Array<{ key: string; day: string; n: number }>>(places.map((p) => p.recent).join(' UNION ALL ')),
    await sql.unsafe<Array<{ n: number }>>(`
      SELECT count(*)::int AS n FROM harness.items i JOIN questions q ON q.id = i.question_id
       WHERE i.stage = 'live' AND ${notImportedItemRaw('i')} AND q.status = 'published' AND q.visibility = 'public' AND q.type = 'mcq_single' AND ${recent('q.created_at')}
         AND (q.created_at AT TIME ZONE 'Asia/Tbilisi')::date > (now() AT TIME ZONE 'Asia/Tbilisi')::date - ${DAYS}`),
    await sql.unsafe<Array<{ n: number }>>(`
      SELECT count(*)::int AS n FROM harness.type_drafts d JOIN questions q ON q.id = d.question_id AND q.status = 'published' AND q.visibility = 'public'
       WHERE d.state = 'published' AND ${notImportedDraftRaw('d')} AND (d.published_at AT TIME ZONE 'Asia/Tbilisi')::date > (now() AT TIME ZONE 'Asia/Tbilisi')::date - ${DAYS}`),
  ];
  return new Map(totals.map((t) => [t.key, {
    stock: t.stock, groups: t.groups, last: t.last ? new Date(t.last).toISOString() : null,
    byDay: new Map(lately.filter((l) => l.key === t.key).map((l) => [l.day, l.n])), byAgents: t.key === 'bank' ? (agents[0]?.n ?? 0) : t.key === 'types' ? (types[0]?.n ?? 0) : null,
  }]));
}
// The counts read every question and board: about a second and a half of work for the database, so not more often.
const countsCache = ttlCache<'counts', Map<string, Counted>>(10 * 60_000);
const repeatsCache = ttlCache<'repeats', Map<string, Repeats>>(10 * 60_000);
const qualityCache = ttlCache<'quality', Map<string, GameQuality>>(10 * 60_000);
/** Of the boards of Tic Tac Toe that are stored, those that players can get: labels and rules take many out. */
const boardsCache = ttlCache<'boards', number>(10 * 60_000);
const readBoards = async (): Promise<number> => (await SHELVES.boards.groups('football-grid')).reduce((n, g) => n + g.live, 0);
const shelfCache = ttlCache<string, LineShelf>(10 * 60_000);
const recipeCache = ttlCache<string, GameRecipe>(10 * 60_000);

interface Read { counted: ReadonlyMap<string, Counted>; waiting: readonly Waiting[]; seats: ReadonlyMap<string, Seat>; notStored: ReadonlySet<string>; quality: ReadonlyMap<string, GameQuality>; repeats: ReadonlyMap<string, Repeats>; refused: ReadonlyMap<string, RefusedLately>; coverage: ReadonlyMap<string, Coverage> | null; boards: number | null }
const readNotStored = async (): Promise<Set<string>> => new Set((await sql<Array<{ game: string }>>`
  SELECT split_part(key, '.', 2) AS game FROM harness.policies WHERE key LIKE 'days.%.store' AND value = 'false'::jsonb`).map((r) => r.game));
const readWaiting = (): Promise<Waiting[]> => sql<Waiting[]>`
  SELECT j.kind, coalesce(d.game, j.input ->> 'game') AS game, count(*)::int AS n, max(j.error) AS error
    FROM harness.jobs j LEFT JOIN harness.day_rounds d ON d.id = j.day_round_id WHERE j.status = 'queued' GROUP BY 1, 2, (j.error ILIKE '%waiting for an account%')`;
const readSeats = async (): Promise<Map<string, Seat>> => new Map((await sql<Seat[]>`
  SELECT id, provider, (state IN ('limit', 'auth') OR blocked_until > now()) AS blocked, state = 'auth' AS lost, last_error AS says FROM harness.accounts WHERE status = 'active'`).map((s) => [s.id, s]));

/** Pure: the last 14 days in Georgia, oldest first, with a zero where nothing was made. */
export function lastDays(byDay: ReadonlyMap<string, number>, now: Date): Array<{ day: string; n: number }> {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tbilisi' }).format(now);
  return Array.from({ length: DAYS }, (_, i) => {
    const day = new Date(Date.parse(`${today}T00:00:00Z`) - (DAYS - 1 - i) * DAY_MS).toISOString().slice(0, 10);
    return { day, n: byDay.get(day) ?? 0 };
  });
}

/** Pure: one game's makers, each counted for this game alone where its work names a game. */
export function gameMakers(game: string, parts: Pick<FlowParts, 'flow' | 'counts' | 'agents' | 'on' | 'builder'>, { waiting, seats, notStored }: Pick<Read, 'waiting' | 'seats' | 'notStored'>, now: Date): GameMaker[] {
  const stored = parts.flow.games.find((g) => g.key === game)?.lastStoredAt ?? null;
  return (ROUTES[game]?.routes ?? []).filter((route) => !(route.unless && parts.on(route.unless))).map((route) => {
    const def = MAKERS.find((m) => m.key === route.maker)!;
    const mine = <T extends { game?: string | null }>(rows: readonly T[]) => rows.filter((r) => !r.game || r.game === game);
    // Off for this game: what it does now is for other games.
    const elsewhere = Boolean(route.when) && !parts.on(route.when!);
    const { stores: _stores, steps, ...view } = makerView(def, elsewhere ? [] : mine(parts.counts), parts.agents, parts.on, stored, now, def.key === 'longshot' ? parts.builder : null, makerIsOn);
    // The Day Builder and the daily draw have a switch for each game: with it off, nothing they make reaches the game.
    const off = elsewhere || (notStored.has(game) && (def.key === 'days' || def.key === 'draw') && view.state !== 'working');
    return { ...view, state: off ? 'off' : view.state, reads: route.reads.map((k) => INPUTS.find((i) => i.key === k)!.name), steps: steps.flatMap((s, i) => (def.steps[i]!.games?.includes(game) === false ? [] : { ...s, does: STEP_WORDS[def.key]?.[s.name] ?? '', stuck: stuckBecause((elsewhere ? [] : mine(waiting)).filter((w) => def.steps[i]!.kinds.includes(w.kind)), seats) })) };
  });
}

/** What the Quality Reader said is the last list of every game that has one. */
const shelvesOf = (game: string): readonly ShelfKey[] => (GAME_SHELVES[game] ? [...GAME_SHELVES[game], 'judged'] : []);

/** They have no agent of their own: they ask from the bank the agents fill for Kick Off. */
const asksWithKickOff = (game: string): boolean => (SAME_AS[game] ?? game) === 'ranked';

/** Whether a game's content comes without a person, and from whom. */
export function madeAlone(game: string, makers: ReadonlyArray<Pick<GameMaker, 'name' | 'run' | 'state' | 'onlyAnswers'>>): { alone: boolean; makes: string } {
  if (asksWithKickOff(game)) return { alone: true, makes: 'Asks from Kick Off’s question bank' };
  const own = makers.filter((m) => m.run !== 'person' && !m.onlyAnswers);
  const at = own.filter((m) => m.state !== 'off');
  if (at.length) return { alone: true, makes: at.map((m) => m.name).join(', ') };
  if (own.length) return { alone: false, makes: `${own.map((m) => m.name).join(', ')} is switched off` };
  // Its prizes come from the lists alone, so a list that is kept up is all it needs.
  if (game === 'squad-spin' && makerIsOn('squad-spin-lists-prod')) return { alone: true, makes: 'Its lists are built again every night' };
  return { alone: false, makes: makers.some((m) => m.onlyAnswers && m.state !== 'off') ? 'New answers come by themselves, new boards from a person' : 'A person loads it' };
}

function lineOf(game: { key: string; name: string; group: GameGroup; state: GameState; content: string; how: string; calendar: ContentGame['calendar']; lasts?: ContentGame['lasts'] }, parts: FlowParts, found: Read, now: Date): GameLine {
  const c = found.counted.get(countKey(game.key));
  const made = lastDays(c?.byDay ?? new Map(), now);
  const total = made.reduce((t, d) => t + d.n, 0);
  const makers = gameMakers(game.key, parts, found, now);
  const calendar = game.group === 'live' ? null : game.calendar;
  const [first] = shelvesOf(game.key);
  const words = first ? shelfWords(game.key, first) : null;
  const repeats = found.repeats.get(game.key) ?? null;
  const more = [game.lasts?.says, repeats && repeatsSay(repeats)].flatMap((s) => (s ? [`${s}.`] : []));
  const unit: [string, string] = countKey(game.key).startsWith('days:') ? ['day', 'days'] : game.key === 'orshabatoba' ? ['show', 'shows'] : (words?.item ?? ['item', 'items']);
  return {
    key: game.key, name: game.name, group: game.group, state: game.state, content: game.content, how: more.length ? `${game.how.replace(/\.$/, '')}. ${more.join(' ')}` : game.how, makers, unit, made, byAgents: c?.byAgents ?? null,
    stock: c?.stock ?? 0, playable: game.key === 'football-grid' ? found.boards : null, groups: c?.groups ?? 0, groupWord: words?.group ?? ['group', 'groups'], lastMadeAt: c?.last ?? null,
    daysLeft: calendar?.daysLeft ?? null, storedThrough: calendar?.storedThrough ?? null, sameAs: asksWithKickOff(game.key) ? shownAs('ranked') : null, quality: found.quality.get(SAME_AS[game.key] ?? game.key) ?? null, qualityRead: READ_PLACES.some((p) => p.game === (SAME_AS[game.key] ?? game.key)), repeats,
    needs: gameNeeds(game.key, { ...madeAlone(game.key, makers), refused: found.refused, runs: makerIsOn, days: found.coverage ? found.coverage.get(game.key) : READ_GAMES.some((g) => g === game.key) ? 'unknown' : undefined }),
    status: game.lasts && game.lasts.days < CARDS_LOW_DAYS ? { tone: 'short', label: game.lasts.days > 0 ? 'Runs out soon' : 'No new day left', says: game.lasts.says } : asksWithKickOff(game.key) && game.state !== 'retired' ? { tone: 'quiet', label: 'No agent of its own', says: 'It asks from the question bank that the agents fill for Kick Off' } : lineStatus({ state: game.state, makers, daysLeft: calendar?.daysLeft ?? null, made: total, lastMadeAt: c?.last ?? null, unit, now, missing: !c && countKey(game.key).startsWith('days:'), repeats, inDuels: (DUEL_GAMES as readonly string[]).includes(game.key) }),
  };
}

/** The listed games, and one that is retired while agents still make its days. */
async function read(now: Date): Promise<GameLines> {
  // One after another: the database lets only so many reads wait at once, and players' reads come first.
  const parts = await contentFlow.parts(now);
  const map = await contentMap.overview(14, now);
  const found: Read = { counted: await countsCache.get('counts', gameLineCounts), waiting: await readWaiting(), seats: await readSeats(), notStored: await readNotStored(), quality: await qualityCache.get('quality', () => qualityReader.byGame()).catch((error: unknown) => { logger.warn({ err: error }, 'What the Quality Reader said is unavailable'); return new Map(); }), repeats: await repeatsCache.get('repeats', () => seenBefore.byGame()).catch((error: unknown) => { logger.warn({ err: error }, 'How often players see repeats is unavailable'); return new Map(); }),
    refused: await refusedLately().catch((error: unknown) => { logger.warn({ err: error }, 'What the check of refused answers said is unavailable'); return new Map(); }),
    boards: await boardsCache.get('boards', readBoards).catch((error: unknown) => { logger.warn({ err: error }, 'How many boards players can get is unavailable'); return null; }),
    coverage: await coverage(now).catch((error: unknown) => { logger.warn({ err: error }, 'How far the stored days are checked is unavailable'); return null; }) };
  const listed = map.games.filter((g) => ROUTES[g.key]).map((g) => lineOf(g, parts, found, now));
  const left = GAMES.filter((g) => g.state() === 'retired' && ROUTES[g.key] && !map.games.some((m) => m.key === g.key))
    .map((g) => lineOf({ key: g.key, name: g.name, group: g.group, state: 'retired', content: g.what, how: '', calendar: null }, parts, found, now))
    .filter((g) => g.status.tone !== 'off');
  return { at: now.toISOString(), paused: parts.flow.paused, games: [...listed, ...left] };
}
/** Kept a week in Redis, so the pages also open at once after a new server started. */
const KEEP_SECONDS = 7 * 86_400;
const redisStore = (): SnapshotStore | null => {
  const redis = getRedisClient();
  return redis?.isReady ? { read: (key) => redis.get(key), write: (key, value) => redis.set(key, value, { EX: KEEP_SECONDS }) } : null;
};
/** Part of the key: raise it when the shape of these answers changes, so a new server never serves an old shape. */
const SHAPE = 5;
const linesCache = snapshotCache<GameLines>(`games.v${SHAPE}`, 10_000, redisStore);
const oneCache = snapshotCache<GameLineDetail>(`game.v${SHAPE}`, 20_000, redisStore);

/** Pure: what a page of a game opens on: today for a calendar, else everything, the newest first. */
export function firstGroup(shelf: Pick<LineShelf, 'key' | 'groups'>): string {
  return shelf.key === 'days' || shelf.key === 'show' ? ((shelf.groups.find((g) => g.note.split(' · ')[0] === 'Today') ?? shelf.groups[0])?.key ?? '') : '';
}

/** What failed in the last day for this game's steps, in plain words, the most common first. */
async function problemsOf(game: string, makers: readonly GameMaker[], agents: FlowParts['agents']): Promise<LineProblem[]> {
  const kinds = new Map(makers.flatMap((m) => MAKERS.find((d) => d.key === m.key)!.steps.flatMap((s) => s.kinds.map((k) => [k, s.name] as const))));
  if (kinds.size === 0) return [];
  const rows = await sql<Array<{ kind: string; agent_slug: string; error: string | null }>>`
    SELECT j.kind, j.agent_slug, left(j.error, 2000) AS error FROM harness.jobs j LEFT JOIN harness.day_rounds d ON d.id = j.day_round_id
     WHERE j.status = 'failed' AND j.finished_at > now() - interval '24 hours' AND j.kind = ANY(${[...kinds.keys()]}) AND coalesce(d.game, j.input ->> 'game', ${game}) = ${game} LIMIT 500`;
  const by = new Map<string, LineProblem>();
  for (const r of rows) {
    const p = { step: kinds.get(r.kind)!, agentName: agents.get(r.agent_slug)?.name ?? r.agent_slug, why: whyFailed(r.error) || 'No reason was kept' };
    const key = `${p.step}|${p.agentName}|${p.why}`;
    by.set(key, { ...p, n: (by.get(key)?.n ?? 0) + 1 });
  }
  return [...by.values()].sort((a, b) => b.n - a.n);
}

async function readOne(key: string, now: Date): Promise<GameLineDetail> {
  // Its line must be as new as the rest of the page, not the last known one.
  const list = await linesCache.fresh('all', () => read(now));
  const line = list.games.find((g) => g.key === key);
  if (!line) throw new NotFoundError('No such game');
  const parts = await contentFlow.parts(now);
  const all: LineShelf[] = [];
  // One after another: a page open for a game must not take the database's connections from players.
  for (const shelf of shelvesOf(key)) {
    const def: ShelfDef = SHELVES[shelf];
    const { title, group, item } = shelfWords(key, shelf);
    const build = async () => ({ key: shelf, title, group, item, href: def.href ?? null, search: def.search ?? false, groups: await def.groups(key) });
    // A person changes the lists of Football Treble here and looks at once whether it worked.
    all.push(await (shelf === 'men' ? build() : shelfCache.get(`${SAME_AS[key] ?? key}:${shelf}`, build)));
  }
  const shelves = all.filter((s) => s.groups.length > 0);
  const top = shelves[0];
  const group = top ? firstGroup(top) : '';
  const first = top ? { shelf: top.key, group, page: await SHELVES[top.key].items(key, { group: group || undefined, page: 0 }) } : null;
  return { ...line, at: list.at, shelves, problems: await problemsOf(key, line.makers.filter((m) => routesNow(key, parts.on).some((r) => r.maker === m.key)), parts.agents), recipe: await recipeCache.get(key, () => gameRecipe(key)), first };
}

export const gameLines = {
  /** Every game on one page. It opens at once on the last known state and is renewed behind it; the counts are ten minutes old at most. */
  list: (now: Date = new Date()): Promise<GameLines> => linesCache.get('all', () => read(now)),

  /** One game: its line, what failed, its shelves with their groups, and what is shown first. */
  async one(key: string, now: Date = new Date()): Promise<GameLineDetail> {
    const known = (await gameLines.list(now)).games.some((g) => g.key === key);
    if (!known) throw new NotFoundError('No such game');
    return oneCache.get(key, () => readOne(key, new Date()));
  },

  /** The list by this name of this game, or a "not found". */
  shelf(key: string, shelf: string): ShelfKey {
    const found = shelvesOf(key).find((s) => s === shelf);
    if (!found || !(listedGames().some((g) => g.key === key) || GAMES.some((g) => g.key === key && g.state() === 'retired'))) throw new NotFoundError('No such list');
    return found;
  },

  /** What is in one group of a shelf, thirty at a time, the newest first. */
  async items(key: string, shelf: string, query: ShelfQuery): Promise<ShelfPage> {
    const def: ShelfDef = SHELVES[gameLines.shelf(key, shelf)];
    if (query.group && def.groupIs && !def.groupIs.test(query.group)) throw new NotFoundError('No such group');
    return def.items(key, def.search ? query : { ...query, q: undefined });
  },

  clearCache(): void {
    linesCache.clear();
    oneCache.clear();
    countsCache.clear();
    boardsCache.clear();
    shelfCache.clear();
    recipeCache.clear();
    qualityCache.clear();
  },
};
