import { missingGameLanguages, shortGames } from './harness.game-supply.js';
import { createHash } from 'node:crypto';
import { config } from '../../core/config.js';
import { ExternalServiceError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { sql, withStatementTimeout } from '../../db/index.js';
import { steadyCache } from '../hq/hq.cache.js';
import { releaseDay } from '../buscaminas/buscaminas.days.js';
import { askedBefore, newQuestions, repeatsAmong } from '../sky-shot/sky-shot.repeats.js';
import { wlHostRunShowAt, wlHostRunWeek } from '../weekend-league/wl-week.js';
import { DRAWN_GAMES, isDrawnGame, makerOf } from './harness.days.drawn.js';
import { nothingDone, readIdle } from './harness.idle.js';
import { blindGames, factStops, tooMany, type Blind, type FactStop, type TooMany, type Unlooked } from './harness.days.hurt.js';
import { daysWithWeak } from './harness.days.judge.js';
import { DAYS_AHEAD } from './harness.days.js';
import { ideasMissing } from './harness.local-desk-orders.js';
import { ideasMissingSays } from './harness.local-desk.pure.js';
import { kickOffCopies } from './harness.kick-off-copies.js';
import { dailyTypes } from './harness.daily-types.js';
import { goalBoards } from './harness.goal-boards.js';
import { checkLists, type ListCheck } from './harness.lists.js';
import { makersService, type MakerView } from './harness.makers.js';
import { partsKeeper, type NotRead } from './harness.output.parts.js';
import { NOT_CONTENT, PUT_OFF, readKinds, steady, stuckLines, type StuckCause } from './harness.output.lines.js';
import { AI_NAME, gptWait, seatIsAlarm, seatsDown, seatView, type GptWait, type QuestionsWait, type SeatAgent, type SeatRow, type SeatView } from './harness.output.seats.js';
import { KICKS_PER_DAY } from '../sky-shot/sky-shot.rules.js';
import { isRoomGameEnabled } from '../room/room.config.js';
import { countGamesAndPages, readBankQuestions, type RepeatsSummary } from './harness.repeats.js';
import { readRepeatSample, repeatsInGames, repeatsLevel, repeatsSaid, repeatsTodo, type RepeatSample } from './harness.repeat-sample.js';
import { DAILY_GAMES, dailyRunway, notPlayable, skyShotLibrary, type RunwayRow } from './harness.runway.js';
import { checkSeatAlarm, noStepAlarm, readCheckSeat, readNoStep } from './harness.typed-alarms.js';
import { cardOfSeat, onSeat } from '../open-answers/open-answers.seat.js';
import { dailyPoolAlarms, readDailyPoolHealth, type DailyPoolHealth } from './harness.daily-pool-health.js';
import { trebleMen } from './harness.treble-men.js';
import type { MovedMan, UnplacedMan } from './harness.treble-men.rules.js';
import { databaseNow, noteSince, shortly, sinceWhen } from './harness.since.js';
import { ROUNDS, roundState } from './harness.rounds.js';
import { untriedSkyDays } from './harness.sky-untried.js';

// What really came out (HQ → Content → Agents → Makers): for every game on the Play page, when the last new thing went
// into it, how much is still wanted, how long the oldest work waits, and why nothing comes when nothing comes. A job
// that says "ok" proves nothing here: only a stored day, a live question or an added answer counts. The content watch
// asks for `alarms` and says each one once on Telegram.
//
// Since when a game waits follows from what is stored. Where nothing says it, the first look that finds a shortage notes the time.

type Db = typeof sql;
/** A read that takes longer is given up: this page must never hold the database. */
const READ_MS = 15_000;
const bounded = <T>(read: (tx: Db) => Promise<T>, ms = READ_MS): Promise<T> => withStatementTimeout((tx) => read(tx as unknown as Db), ms);

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** What is known of one output, before anybody judges it. */
export interface Evidence {
  key: string;
  name: string;
  unit: [one: string, many: string];
  on: boolean;
  /** How long nothing may come while something is wanted. */
  quietHours: number;
  lastAt: Date | null;
  have: number | null;
  want: number | null;
  /** Since when something is wanted; null: nothing is. */
  wantedSince: Date | null;
  /** Work that is on its way, and since when the oldest of it is. */
  waiting: number;
  waitingSince: Date | null;
  /** Finished, and only a person can put it in the game. */
  forPerson?: { n: number; since: Date } | null;
  /** Since the last one came out: how many were made and turned down, how many jobs ended well, how many failed. */
  turnedDown: number;
  jobsDone: number;
  jobsFailed: number;
  /** The agents it cannot do without. */
  agents: readonly string[];
  /** HQ makes it, so it rests while HQ is paused. */
  byHq: boolean;
  /** The maker outside HQ it comes from (harness.makers.list.ts). */
  maker?: string;
  /** Its last words when it brought nothing. */
  says: string;
  /** A program outside HQ that is writing right now. */
  atWork?: boolean;
  /** Nobody ever said how much is wanted: only when the last one came is known. */
  noAim?: boolean;
  /** Players have enough for weeks, so nothing coming is no emergency yet. */
  calm?: boolean;
}

/** Days a game should have and has not. `today`: players find nothing now. `holes`: later days are there and these are not. */
export interface Gaps { today: boolean; holes: string[] }

/** `text` for HQ. `plain`: without the names of accounts and the raw words of a program, for a message that leaves HQ. */
export interface Why { text: string; plain: string; /** Of an account: somebody has to log in again, it does not come back by itself. */ login?: boolean }
const same = (text: string): Why => ({ text, plain: text });
const ASK_HQ = 'HQ shows why';

/** missing: today has no round, or a day between two others has none. ok: something came lately. full: nothing is wanted. stopped: wanted, and nothing comes. person: a person has to put it in. off: switched off. seen: only the last one is known. */
export type OutputState = 'missing' | 'ok' | 'full' | 'stopped' | 'person' | 'off' | 'seen';
export interface OutputView {
  key: string;
  name: string;
  unit: [string, string];
  state: OutputState;
  lastAt: string | null;
  have: number | null;
  want: number | null;
  waiting: number;
  waitingSince: string | null;
  /** Since when it stands still, and why, for `stopped` and `person`. */
  since: string | null;
  why: string;
  plain: string;
  /** It stands still because its agents have no AI account: said with the accounts, not again for itself. */
  noAccount: boolean;
  /** Not red: there is plenty left. */
  calm: boolean;
  byHq: boolean;
  gaps: Gaps | null;
}
export interface Alarm extends Why { key: string; name: string; level: 'red' | 'orange' }

const ge = (at: Date | string): string => new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Asia/Tbilisi' }).format(new Date(at)).replace(',', '');
const many = (n: number, [one, more]: readonly [string, string]): string => `${n.toLocaleString('en-US')} ${n === 1 ? one : more}`;
const latest = (...times: Array<Date | null>): Date | null => times.reduce((a, b) => (b && (!a || b > a) ? b : a), null);

/** Pure: why nothing comes, the first cause that explains it. */
export function whyStopped(e: Evidence, down: ReadonlyMap<string, Why>): Why {
  const stuck = e.agents.map((a) => down.get(a)).find(Boolean);
  if (stuck) return stuck;
  if (e.turnedDown > 0) return same(`${many(e.turnedDown, ['was', 'were'])} made and turned down, none passed`);
  if (e.jobsFailed > 0 && e.jobsFailed >= e.jobsDone) return same(`${many(e.jobsFailed, ['job', 'jobs'])} failed`);
  if (e.says) return { text: e.says, plain: ASK_HQ };
  if (e.jobsDone > 0) return same(`${many(e.jobsDone, ['job', 'jobs'])} ended well, but nothing came out`);
  if (e.atWork) return same(`Its writer is at work${e.waiting > 0 ? `: ${many(e.waiting, e.unit)} on the way, none finished yet` : ', but nothing is finished yet'}`);
  return same(e.waiting > 0 ? `${many(e.waiting, e.unit)} ${e.waiting === 1 ? 'waits' : 'wait'}, and nothing works on ${e.waiting === 1 ? 'it' : 'them'}` : 'Nothing works on it');
}

const dayName = (day: string): string => new Date(`${day}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const holeWords = (holes: readonly string[]): string => `${many(holes.length, ['coming day has', 'coming days have'])} no round although later ones do, the first on ${dayName(holes[0]!)}`;

/** Pure: the days that are missing among those stored. `from`: the game's first day, or today. `playable`: what is there today can be played. */
export function gapsOf(stored: readonly string[], today: string, playable: boolean, game: { startsOn?: string; lastAllowed: string }): Gaps {
  const have = new Set(stored);
  const from = game.startsOn && game.startsOn > today ? game.startsOn : today;
  const last = [...stored].sort().at(-1) ?? '';
  const holes: string[] = [];
  for (let day = from; day < last && day <= game.lastAllowed; day = new Date(Date.parse(day) + DAY).toISOString().slice(0, 10)) if (day !== today && !have.has(day)) holes.push(day);
  return { today: from === today && today <= game.lastAllowed && !(playable && have.has(today)), holes };
}

/** Pure: what one output is doing. `down`: the agents no AI account can run now, and why. */
export function outputOf(e: Evidence, down: ReadonlyMap<string, Why>, now: Date, gaps: Gaps | null = null): OutputView {
  const view = { key: e.key, name: e.name, unit: e.unit, lastAt: e.lastAt?.toISOString() ?? null, have: e.have, want: e.want, waiting: e.waiting, waitingSince: e.waitingSince?.toISOString() ?? null, byHq: e.byHq, gaps, noAccount: false, calm: e.calm ?? false };
  const still = (state: OutputState, since: Date | null = null, why: Why = same('')): OutputView => ({ ...view, state, since: since?.toISOString() ?? null, why: why.text, plain: why.plain });
  // Whatever came in for later days, and whether or not HQ still makes them: a player who opens the game finds nothing.
  if (gaps?.today) return still('missing', null, same('Today has no round'));
  if (gaps?.holes.length) return still('missing', null, same(holeWords(gaps.holes)));
  if (!e.on) return still('off');
  if (e.noAim) return still('seen');
  const long = (since: Date) => now.getTime() - since.getTime() > e.quietHours * HOUR;
  if (e.forPerson && long(latest(e.forPerson.since, e.lastAt)!)) return still('person', e.forPerson.since, same(`${many(e.forPerson.n, e.unit)} ${e.forPerson.n === 1 ? 'waits' : 'wait'} for a person`));
  if (!e.wantedSince) return still('full');
  // Wanted for an hour is not "nothing for a week", however long ago the last one came.
  const since = latest(e.lastAt, e.wantedSince)!;
  return long(since) ? { ...still('stopped', since, whyStopped(e, down)), noAccount: e.agents.map((a) => down.get(a)).find(Boolean)?.login === false } : still('ok');
}

// ── what is read ──

/** Off the Play page: their days may end without a word. */
const NOT_PLAYED: ReadonlySet<string> = new Set(['ultimo']);
/** Games that deal a day themselves whenever none is stored, HQ's switch on or off: a day missing in HQ's calendar is none players miss. */
const DEALS_ITSELF: ReadonlySet<string> = new Set(['card-detective']);
/** Pure: whether HQ makes the days of this game. A game that deals itself counts only once its switch is really on. */
export const hqMakesDays = (game: string, store: unknown): boolean => (DEALS_ITSELF.has(game) ? store === true : store !== false);
/** The names players see; the runway keeps the ones the tables have. */
const NAMES: Readonly<Record<string, string>> = { conexiones: 'Connections', 'dato-falso': 'Odd One Out', 'football-race': 'Horserace', 'grid-daily': 'Daily Tic Tac Toe', minuto: 'What Minute?', pistas: 'Who Am I?', 'shared-player': 'Played for Both', tenable: 'Top 10' };
const DAY_AGENTS: Readonly<Record<string, readonly string[]>> = { pistas: ['day-builder', 'fact-checker', 'localizer', 'locale-checker'], minuto: ['day-builder', 'fact-checker', 'localizer', 'locale-checker'] };
const MAKER_OF: Readonly<Record<string, string>> = { darts501: 'darts-days', 'sky-shot': 'sky-shot-days' };
const DARTS_AHEAD = 30;
/** Its questions come twice a day, 12 hours apart: two rounds without one, and an hour. */
const SKY_QUIET_HOURS = 25;
/** With fewer days of Sky Shot than this left, no new questions is an emergency. */
const SKY_CALM_DAYS = 14;
/** Pure: how many unused questions Sky Shot lacks for the days it should have stored; null: none. */
export function skyQuestionsWanted(daysLeft: number, wantDays: number, unused: number): number | null {
  const want = Math.max(0, wantDays - daysLeft) * KICKS_PER_DAY;
  return unused < want ? want : null;
}

/** Pure: how many days ahead a game should have, never past the end of its calendar. */
export function wantedDays(game: string, row: Pick<RunwayRow, 'calendarEnds'>, policy: unknown, today: string): number {
  const said = Number(policy);
  const own = game === 'sky-shot' ? Math.max(0, config.SKY_SHOT_DAYS_AHEAD - 1) : game === 'darts501' ? DARTS_AHEAD : isDrawnGame(game) ? DRAWN_GAMES[game].ahead : DAYS_AHEAD;
  const ahead = policy !== undefined && policy !== null && Number.isFinite(said) && said >= 0 ? Math.trunc(said) : own;
  return row.calendarEnds ? Math.min(ahead, Math.max(0, Math.round((Date.parse(row.calendarEnds) - Date.parse(today)) / DAY))) : ahead;
}

/**
 * Pure: the moment the days that are left became too few. A day opens at 07:00 in Georgia, 03:00 UTC. `setAt`: when a
 * person last set how many there should be, or switched the game on: nobody was short by that number before.
 */
export const shortSince = (daysLeft: number, want: number, today: string, setAt: Date | null = null): Date | null =>
  daysLeft >= want ? null : latest(new Date(Date.parse(`${today}T03:00:00Z`) - (want - daysLeft - 1) * DAY), setAt);

interface LineRow { key: string; last: Date | null; waiting: number; oldest: Date | null; begun: Date | null; down: number }

const KICK_OFF_JOBS = ['plan', 'make', 'quality_judge', 'fact_check', 'localize', 'locale_check', 'content_write'];
const TYPE_JOBS = ['types_judge', 'types_answer', 'types_facts', 'types_write', 'types_read'];
const GOAL_JOBS = ['goal_draw', 'goal_check', 'goal_facts', 'goal_read', 'goal_look'];
const ROUND_JOBS = ['round_plan', 'round_write', 'round_check', 'round_localize', 'round_locale_check'];

/** The lines that have no calendar. `begun`: the first work since the last one came out, so a week without need is not a stop. */
const readLines = (tx: Db) => tx<LineRow[]>`
  WITH kick AS (SELECT max(created_at) AS last FROM room_pool WHERE game = 'zone_match'),
  open_items AS (SELECT count(*)::int AS n, min(created_at) AS oldest FROM harness.items i WHERE mode = 'classic' AND stage IN ('draft', 'validated', 'verified', 'localized', 'approved')
    -- What is made for one country never comes to Kick Off.
    AND NOT EXISTS (SELECT 1 FROM harness.briefs b WHERE b.id = i.brief_id AND b.local_game IS NOT NULL)),
  open_briefs AS (SELECT count(*)::int AS n, min(created_at) AS oldest FROM harness.briefs WHERE mode = 'classic' AND status = 'open' AND local_game IS NULL),
  no_items AS (SELECT count(*)::int AS n, min(i.created_at) AS oldest FROM harness.items i, kick WHERE i.mode = 'classic' AND i.stage = 'rejected' AND i.updated_at > coalesce(kick.last, '-infinity')
    AND NOT EXISTS (SELECT 1 FROM harness.briefs b WHERE b.id = i.brief_id AND b.local_game IS NOT NULL)),
  types AS (SELECT max(published_at) AS last,
      count(*) FILTER (WHERE state IN ('judge', 'answer', 'facts', 'write', 'read', 'ready'))::int AS waiting, min(created_at) FILTER (WHERE state IN ('judge', 'answer', 'facts', 'write', 'read', 'ready')) AS oldest FROM harness.type_drafts),
  no_types AS (SELECT count(*)::int AS n, min(d.created_at) AS oldest FROM harness.type_drafts d, types WHERE d.state = 'refused' AND d.updated_at > coalesce(types.last, '-infinity')),
  goals AS (SELECT max(decided_at) FILTER (WHERE state = 'live') AS last,
      count(*) FILTER (WHERE state IN ('draw', 'check', 'facts', 'read', 'look'))::int AS waiting, min(created_at) FILTER (WHERE state IN ('draw', 'check', 'facts', 'read', 'look')) AS oldest FROM harness.goal_boards),
  no_goals AS (SELECT count(*)::int AS n, min(b.created_at) AS oldest FROM harness.goal_boards b, goals WHERE b.state IN ('refused', 'dropped') AND b.updated_at > coalesce(goals.last, '-infinity')),
  person AS (SELECT count(*)::int AS n, min(b.updated_at) AS oldest FROM harness.goal_boards b WHERE ${goalBoards.forPersonNow(tx)}),
  refused AS (SELECT max(state_at) FILTER (WHERE state = 'added') AS last,
      count(*) FILTER (WHERE state IN ('found', 'ready') AND verdict = 'right')::int AS waiting, min(state_at) FILTER (WHERE state IN ('found', 'ready') AND verdict = 'right') AS oldest FROM harness.refused_answers),
  ttt AS (SELECT max(ran_at) FILTER (WHERE status = 'updated' AND players_added + facts_added > 0) AS last, (SELECT waiting FROM football_grid_answer_nights ORDER BY night DESC LIMIT 1) AS waiting,
      min(ran_at) FILTER (WHERE waiting > 0 AND ran_at > coalesce((SELECT max(ran_at) FROM football_grid_answer_nights WHERE waiting = 0), '-infinity')) AS oldest FROM football_grid_answer_nights),
  last_seen AS (SELECT 'auction' AS key, max(c.created_at) AS last FROM auction_pack_cards c JOIN auction_packs p ON p.id = c.pack_id AND p.status = 'active'
    UNION ALL SELECT 'closest-wins', max(created_at) FROM room_pool WHERE game = 'aproximado' AND enabled
    UNION ALL SELECT 'monday-show', max(updated_at) FROM wl_show_packs
    UNION ALL SELECT 'duels', max(created_at) FROM duel_pool WHERE game <> 'ultimo'
    UNION ALL SELECT 'sky', max(created_at) FROM sky_shot_questions WHERE status = 'ready')
  SELECT 'kick-off' AS key, kick.last, open_items.n + open_briefs.n AS waiting, least(open_items.oldest, open_briefs.oldest) AS oldest, least(open_items.oldest, open_briefs.oldest, no_items.oldest) AS begun, no_items.n AS down FROM kick, open_items, open_briefs, no_items
  UNION ALL SELECT 'types', types.last, types.waiting, types.oldest, least(types.oldest, no_types.oldest), no_types.n FROM types, no_types
  UNION ALL SELECT 'goals', goals.last, goals.waiting, goals.oldest, least(goals.oldest, no_goals.oldest), no_goals.n FROM goals, no_goals
  UNION ALL SELECT 'goals-person', NULL, person.n, person.oldest, NULL, 0 FROM person
  UNION ALL SELECT 'refused', refused.last, refused.waiting, refused.oldest, refused.oldest, 0 FROM refused
  UNION ALL SELECT 'ttt', ttt.last, coalesce(ttt.waiting, 0), ttt.oldest, ttt.oldest, 0 FROM ttt
  UNION ALL SELECT key, last, 0, NULL, NULL, 0 FROM last_seen`;

/** Jobs that ended since the last thing came out, by line. A day's round names its game. */
const readJobs = (tx: Db, since: ReadonlyArray<{ line: string; kinds: readonly string[]; game: string | null; at: Date }>) => tx<Array<{ line: string; done: number; failed: number }>>`
  SELECT s.line, count(j.id) FILTER (WHERE j.status = 'done')::int AS done, count(j.id) FILTER (WHERE j.status = 'failed')::int AS failed
    FROM jsonb_to_recordset(${tx.json(since as never)}::jsonb) AS s(line text, kinds jsonb, game text, at timestamptz)
    LEFT JOIN harness.jobs j ON s.kinds ? j.kind AND j.finished_at > greatest(s.at, now() - interval '14 days') AND (j.input ->> 'line') IS DISTINCT FROM 'bank'
      AND (s.game IS NULL OR s.game = coalesce((SELECT d.game FROM harness.day_rounds d WHERE d.id = j.day_round_id), j.input ->> 'game'))
   GROUP BY 1`;

interface DaysRow { key: string; last: Date | null; down: number; open: number; oldest: Date | null; stored: string[] | null; playable: boolean }
/** When a day of each game was last added, which are there from today on, and what the Day Builder dropped since. */
async function readDays(tx: Db, today: string): Promise<Map<string, DaysRow>> {
  const rows = await tx.unsafe<DaysRow[]>(PLAYED.map((g) => `
    SELECT '${g.key}' AS key, d.last, ${g.key in DAY_AGENTS ? `(SELECT count(*)::int FROM harness.day_rounds r WHERE r.game = '${g.key}' AND r.status = 'dropped' AND r.updated_at > coalesce(d.last, '-infinity'))` : '0'} AS down,
      ${g.key in DAY_AGENTS ? `(SELECT count(*)::int FROM harness.day_rounds r WHERE r.game = '${g.key}' AND r.status NOT IN ('used', 'dropped'))` : '0'} AS open,
      ${g.key in DAY_AGENTS ? `(SELECT min(created_at) FROM harness.day_rounds r WHERE r.game = '${g.key}' AND r.status NOT IN ('used', 'dropped'))` : 'NULL::timestamptz'} AS oldest,
      (SELECT array_agg(day::text ORDER BY day) FROM public.${g.table} WHERE day >= $1::date) AS stored, EXISTS (SELECT 1 FROM public.${g.table} WHERE day = $1::date${notPlayable(g.key)}) AS playable
      FROM (SELECT max(created_at) AS last FROM public.${g.table} WHERE true${notPlayable(g.key)}) d`).join(' UNION ALL '), [today]);
  return new Map(rows.map((r) => [r.key, r]));
}
const PLAYED = DAILY_GAMES.filter((g) => !NOT_PLAYED.has(g.key));

/** What Kick Off is short of, as the planner counts it. */
const readShortage = async (tx: Db): Promise<number> => (await tx<Array<{ n: number }>>`
  SELECT coalesce(sum(greatest(h.shortage, 0)), 0)::int AS n
    FROM harness.contracts c CROSS JOIN LATERAL harness.classic_health((c.body -> 'ranked' ->> 'view_cap_30d')::int) h WHERE c.mode = 'classic' AND c.active`)[0]?.n ?? 0;

/** `refused_at`: a run can fail for many reasons, so only one that speaks of the limit or the login counts. */
const readSeats = (tx: Db) => tx<SeatRow[]>`
  SELECT a.id, a.provider, a.label, a.status, a.reserved_for_people, a.soft_pct, a.state, a.blocked_until, a.windows, a.last_error, w.at AS worked_at,
         (SELECT min(r.started_at) FROM harness.runs r WHERE r.account_id = a.id AND r.status = 'failed' AND r.error ~* '(limit|log ?in|auth|credit|40[13])' AND r.started_at > coalesce(w.at, now() - interval '30 days')) AS refused_at
    FROM harness.accounts a LEFT JOIN LATERAL (SELECT max(r.started_at) AS at FROM harness.runs r WHERE r.account_id = a.id AND r.status = 'succeeded' AND r.started_at > now() - interval '30 days') w ON true
   WHERE a.status = 'active' AND NOT a.reserved_for_people ORDER BY a.id`;

const CHECKER = 'fact-checker';
const readAgents = (tx: Db, now: Date) => tx<SeatAgent[]>`
  SELECT a.slug, a.name, a.status, a.provider, a.alt_provider, a.alt_model, a.primary_account, a.fallback_accounts, coalesce(q.n, 0)::int AS queued, q.oldest
    FROM harness.agents a
    LEFT JOIN (SELECT agent_slug, count(*) AS n, min(CASE WHEN ${PUT_OFF(tx)} THEN created_at ELSE greatest(created_at, not_before) END) AS oldest
                 FROM harness.jobs WHERE status = 'queued' AND kind !~ ${NOT_CONTENT} AND (not_before <= ${now} OR ${PUT_OFF(tx)}) GROUP BY 1) q ON q.agent_slug = a.slug
   WHERE a.status <> 'archived'`;

/** The new questions of Kick Off that Claude checked alone since GPT's last check, those that no account could take, and the GPT accounts they are for. */
const readQuestionsWait = async (tx: Db, now: Date): Promise<QuestionsWait> => (await tx<[QuestionsWait]>`
  SELECT q.alone, q.waiting, q.oldest, coalesce((
           SELECT jsonb_agg(jsonb_build_object('id', a.id, 'label', a.label, 'status', a.status, 'reserved_for_people', a.reserved_for_people, 'state', a.state, 'read_at', a.windows -> 'seven_day' ->> 'seen_at') ORDER BY a.id)
             FROM harness.accounts a JOIN harness.agents f ON f.slug = ${CHECKER} AND (a.id = f.primary_account OR a.id = ANY (f.fallback_accounts)) WHERE a.provider = 'codex'), '[]') AS seats
    FROM (SELECT count(*) FILTER (WHERE alone)::int AS alone, count(*) FILTER (WHERE NOT alone)::int AS waiting, min(at) AS oldest FROM (
            SELECT false AS alone, created_at AS at FROM harness.jobs WHERE status = 'queued' AND kind = 'fact_check' AND ${PUT_OFF(tx)}
            UNION ALL
            SELECT true, finished_at FROM harness.jobs WHERE agent_slug = ${CHECKER} AND kind = 'fact_check' AND status = 'done' AND result ? 'one_maker'
               AND finished_at > coalesce((SELECT started_at FROM harness.runs WHERE agent_slug = ${CHECKER} AND status = 'succeeded' AND model LIKE 'gpt-%' ORDER BY started_at DESC LIMIT 1), '-infinity')
               AND finished_at > ${now}::timestamptz - interval '14 days') w) q`)[0];

/** Finished questions that stay out of the game because the last look for a repeat keeps failing (the worker notes each try). */
const readLastLook = async (tx: Db): Promise<{ waiting: number; oldest: Date | null }> => (await tx<[{ waiting: number; oldest: Date | null }]>`
  SELECT count(e.at)::int AS waiting, min(e.at) AS oldest
    FROM harness.items i CROSS JOIN LATERAL (SELECT min(created_at) AS at FROM harness.events WHERE item_id = i.id AND type = 'last_look_failed') e
   WHERE i.mode = 'classic' AND i.stage IN ('localized', 'approved') AND i.question_id IS NULL`)[0];

/** Work that waits and does not get done. `agent`: the line it is of. `backAt`: for `accounts`, when the first has room again. */
export interface QueueView { agent: string; name: string; waiting: number; since: string; why: string; plain: string; cause: StuckCause; backAt: string | null; kinds: string[]; gptWeek?: boolean }
export interface RoomPoolStock {
  game: string;
  name: string;
  enabled: number;
  want: number;
  lastAt: string | null;
  /** Per-difficulty counts for games that require every tier to deal a match (e.g. Darts 501). */
  tiers?: Record<string, number>;
  /** Minimum enabled items expected in each required tier. */
  tierWant?: number;
}
/** `countedAt`: when the oldest of the slow numbers was counted, null when none is known (what Kick Off, the Daily Challenges and the goals still want, and the lists of names). */
export interface OutputBoard { at: string; countedAt: string | null; paused: boolean; outputs: OutputView[]; seats: SeatView[]; queues: QueueView[]; /** What is held back on purpose, in words and without an alarm. */ waits?: string[]; /** The accounts have room again since then, and their alarm stands for a while yet. */ accountsEased?: string | null; lists: ListCheck; repeats?: RepeatsSummary; /** What an agent found in a random part of the new questions, last Monday. */ repeatSample?: RepeatSample | null; /** Both numbers in words, for the page also when neither is an alarm. */ repeatsSaid?: string | null; roomPools?: RoomPoolStock[]; trebleStale?: { listId: string | null; moved: MovedMan[]; unplaced?: UnplacedMan[] }; dailyPools?: DailyPoolHealth[]; tooManyWrong?: TooMany | null; /** Games that stopped for themselves. */ factStops?: FactStop[]; /** Games whose stored days the last look could hold against nothing. */ blindDays?: Blind[]; /** After the quiet hours: games not looked at tonight, or whose look failed. */ unlookedDays?: Unlooked[]; /** What could not be read, and the lines left out because of it. */ notRead: NotRead[]; unknown: Array<{ key: string; name: string }>; alarms: Alarm[] }

/** Finished, and nobody took the last look for this long. */
const LAST_LOOK_MS = HOUR;
/** Its line in the list above says it already, or it has no players: Squad Spin is off the Play page. */
const MAKER_LEFT_OUT = /^squad-spin|-staging$/;

/** Runs are kept for 60 days: one that never went well is told before its first is forgotten. */
const NEVER_WELL_MS = 45 * DAY;
/** Pure: a maker outside HQ that has not had a good run for two of its rounds, and at least a day and a half. */
export function makerStands(m: Pick<MakerView, 'id' | 'host' | 'isOn' | 'state' | 'every' | 'startedAt' | 'finishedAt' | 'lastOkAt' | 'firstRunAt' | 'runs' | 'switchedAt'>, now: Date): Date | null {
  if (m.host === 'hand' || !m.isOn || MAKER_LEFT_OUT.test(m.id) || (m.state !== 'failed' && m.state !== 'late')) return null;
  const good = [m.lastOkAt, m.switchedAt, ...m.runs.filter((r) => r.result !== 'failed').map((r) => r.at)].filter((t): t is string => t !== null).sort().at(-1);
  // Never a good one: counted from its first bad one.
  const since = good ?? m.firstRunAt;
  if (!since) return null;
  const room = Math.max(2 * (m.every ?? 1_440) * 60_000, m.every !== null && m.every < 1_440 ? 0 : 36 * HOUR);
  return now.getTime() - Date.parse(since) > (good ? room : Math.min(room, NEVER_WELL_MS)) ? new Date(since) : null;
}

const aiName = (provider: string): string => AI_NAME[provider] ?? 'AI';
/** An account's own id is nobody's business outside HQ, and the key has to stay the same for as long as the alarm lasts. */
const seatKey = (id: string): string => `seat:${createHash('sha256').update(id).digest('hex').slice(0, 8)}`;

const HEAVY_MAKERS: ReadonlySet<string> = new Set(['football-copy', 'facts-gate', 'career-store', 'world-careers', 'judge-test']);
const HUNG_DEFAULT_MS = 2 * HOUR;
const HUNG_HEAVY_MS = 4 * HOUR;

/**
 * Pure: an active maker with an open unfinished run far past a normal run duration (possible hang).
 * Stays active even after `makerStateOf` flips the stale open run from `running` to `failed` at 6h,
 * preventing a silent alarm gap before `makerStands` takes over.
 */
export function makerHung(m: Pick<MakerView, 'id' | 'host' | 'isOn' | 'state' | 'startedAt' | 'finishedAt'>, now: Date): Date | null {
  if (m.host === 'hand' || !m.isOn || !m.startedAt || MAKER_LEFT_OUT.test(m.id)) return null;
  if (m.state !== 'running' && m.state !== 'failed') return null;
  const started = Date.parse(m.startedAt);
  if (!Number.isFinite(started)) return null;
  if (m.finishedAt) {
    const finished = Date.parse(m.finishedAt);
    if (Number.isFinite(finished) && finished >= started) return null;
  }
  const limit = HEAVY_MAKERS.has(m.id) ? HUNG_HEAVY_MS : HUNG_DEFAULT_MS;
  return now.getTime() - started > limit ? new Date(started) : null;
}

/**
 * Production data jobs whose result is not reflected in a daily calendar: a run
 * that exits "nothing" or stops producing useful output must surface as an alarm.
 */
const DATA_JOB_MAX_QUIET_DAYS: Readonly<Record<string, { days: number; transferWindowOnly?: boolean }>> = {
  'auction-keeper-prod': { days: 3 },
  'shared-player-lists-prod': { days: 3 },
  'pass-chain-prod': { days: 3 },
  'ttt-refusals': { days: 4 },
  'transfer-watcher': { days: 7, transferWindowOnly: true },
  'season-pages': { days: 3 },
  'match-archives': { days: 10 },
  'facts-gate': { days: 2 },
  'football-copy': { days: 2 },
};

const GEORGIA_OFFSET_MS = 4 * HOUR;
/**
 * Start timestamp of the active transfer window in Georgia time (Asia/Tbilisi, UTC+4 — no DST),
 * or null outside Jan / Jun–Sep. Clamping quiet-time measurement to the window start avoids false
 * alarms on Jan 1 or Jun 1 caused by preceding off-season silence.
 */
function transferWindowStartMs(now: Date): number | null {
  const geNow = new Date(now.getTime() + GEORGIA_OFFSET_MS);
  const y = geNow.getUTCFullYear();
  const m = geNow.getUTCMonth() + 1; // 1 = Jan, 6..9 = Jun..Sep
  if (m === 1) return Date.UTC(y, 0, 1, 0, 0, 0) - GEORGIA_OFFSET_MS;
  if (m >= 6 && m <= 9) return Date.UTC(y, 5, 1, 0, 0, 0) - GEORGIA_OFFSET_MS;
  return null;
}

/** Pure: a tracked production data job with no real `ok` output within its allowed quiet window. */
export function makerOutputSilent(
  m: Pick<MakerView, 'id' | 'host' | 'isOn' | 'lastOkAt' | 'firstRunAt' | 'switchedAt'>,
  now: Date,
): { since: Date; maxDays: number } | null {
  if (m.host === 'hand' || !m.isOn) return null;
  const rule = DATA_JOB_MAX_QUIET_DAYS[m.id];
  if (!rule) return null;
  let windowStart: number | null = null;
  if (rule.transferWindowOnly) {
    windowStart = transferWindowStartMs(now);
    if (windowStart === null) return null;
  }
  const since = [m.lastOkAt, m.switchedAt].filter((t): t is string => t !== null).sort().at(-1) ?? m.firstRunAt;
  if (!since) return null;
  const sinceMs = Date.parse(since);
  if (!Number.isFinite(sinceMs)) return null;
  const effectiveMs = windowStart !== null ? Math.max(sinceMs, windowStart) : sinceMs;
  return now.getTime() - effectiveMs > rule.days * DAY ? { since: new Date(effectiveMs), maxDays: rule.days } : null;
}

/** Minimum enabled items expected in multiplayer/friends room pools before HQ warns. */
const ROOM_POOL_TARGETS: ReadonlyArray<{ game: string; name: string; want: number; requiredTiers?: readonly string[]; tierWant?: number }> = [
  // Ten tournaments, not rounds: the room deals a new race out of one each time.
  { game: 'football_race', name: 'Horserace rooms', want: 10 },
  { game: 'conexiones', name: 'Connections rooms', want: 100, requiredTiers: ['easy', 'medium', 'hard'], tierWant: 20 },
  { game: 'darts501', name: 'Darts 501 rooms', want: 80, requiredTiers: ['easy', 'medium', 'hard'], tierWant: 15 },
  { game: 'dato_falso', name: 'Odd One Out rooms', want: 150, requiredTiers: ['easy', 'medium', 'hard'], tierWant: 30 },
  { game: 'tenable', name: 'Top 10 rooms', want: 150, requiredTiers: ['easy', 'medium', 'hard'], tierWant: 30 },
];

const readRoomPools = async (tx: Db): Promise<RoomPoolStock[]> => {
  const rows = await tx<Array<{ game: string; difficulty: string | null; enabled: number; last_at: Date | null }>>`
    SELECT game, difficulty, count(*) FILTER (WHERE enabled)::int AS enabled, max(created_at) AS last_at
      FROM public.room_pool
     WHERE game = ANY(${ROOM_POOL_TARGETS.map((t) => t.game)}::text[])
     GROUP BY game, difficulty`;
  return ROOM_POOL_TARGETS.map((t) => {
    const mine = rows.filter((r) => r.game === t.game);
    const enabled = mine.reduce((sum, r) => sum + (r.enabled ?? 0), 0);
    const lastDate = mine.reduce<Date | null>((max, r) => (r.last_at && (!max || r.last_at > max) ? new Date(r.last_at) : max), null);
    const base: RoomPoolStock = { game: t.game, name: t.name, enabled, want: t.want, lastAt: lastDate ? lastDate.toISOString() : null };
    if (t.requiredTiers) {
      const tiers: Record<string, number> = {};
      for (const tier of t.requiredTiers) {
        tiers[tier] = mine.find((r) => r.difficulty === tier)?.enabled ?? 0;
      }
      base.tiers = tiers;
      base.tierWant = t.tierWant;
    }
    return base;
  });
};

/**
 * Pure: low-stock alarms for multiplayer/friends room pools.
 * Checks both aggregate enabled stock (red < half target, orange < target) and required difficulty
 * tiers (e.g. Darts 501 needs easy/medium/hard: red if any tier is empty or below half tier target).
 */
export function roomPoolAlarms(pools: readonly RoomPoolStock[]): Alarm[] {
  const out: Alarm[] = [];
  for (const p of pools) {
    const tierEntries = p.tiers && p.tierWant ? Object.entries(p.tiers) : [];
    const lowTiers = tierEntries.filter(([, count]) => count < p.tierWant!);
    const totalLow = p.enabled < p.want;
    if (!totalLow && !lowTiers.length) continue;

    const emptyTier = lowTiers.some(([, count]) => count === 0);
    const redTier = lowTiers.some(([, count]) => count * 2 < p.tierWant!);
    const level: Alarm['level'] = (totalLow && p.enabled * 2 < p.want) || emptyTier || redTier ? 'red' : 'orange';
    const tierNote = lowTiers.length
      ? ` (low tiers: ${lowTiers.map(([k, v]) => `${k} ${v}/${p.tierWant}`).join(', ')})`
      : '';
    const msg = totalLow
      ? `${p.name}: only ${p.enabled} ready in pool (want at least ${p.want})${tierNote}`
      : `${p.name}: ${p.enabled} total ready, but missing difficulty balance${tierNote}`;
    out.push({ key: `pool:${p.game}`, name: p.name, level, ...same(msg) });
  }
  return out;
}

/** Two times this near are one to a person. */
const NEAR_MS = 90 * 60_000;
/**
 * Pure: work waits only because the AI accounts are used up, or have used the share it may have: one alarm for all of it, under
 * one key for as long as anything waits, with when the first goes on. Red once a game gets nothing new because of it.
 */
export function accountsAlarm(lines: readonly QueueView[], stopped: readonly OutputView[], eased: string | null = null): Alarm[] {
  if (!lines.length && !stopped.length) {
    return eased ? [{ key: 'accounts', name: 'AI accounts', level: 'orange', ...same(`AI accounts have room again since ${ge(eased)}, and the work that waited goes on. Nothing to do: this message ends when it stays so for an hour`) }] : [];
  }
  const backs = lines.flatMap((l) => (l.backAt ? [l.backAt] : [])).sort();
  const first = backs[0];
  const later = (at: string | null) => (at && first && Date.parse(at) - Date.parse(first) > NEAR_MS ? `, again about ${ge(at)}` : !at && first ? ', nobody knows when it goes on' : '');
  const say = (whose: (o: OutputView) => string) => [
    'AI accounts are used up, or have used their share of the week.',
    ...(lines.length ? [`${lines.length === 1 ? 'This waits' : `${lines.length} kinds of work wait`}: ${lines.map((l) => `${l.name} (${many(l.waiting, ['job', 'jobs'])} since ${ge(l.since)}${later(l.backAt)})`).join(', ')}.`] : []),
    ...stopped.map((o) => `${o.name} has got nothing new since ${ge(o.since!)}. ${whose(o)}.`),
    ...(lines.length ? [first ? `${backs.length > 1 ? 'The first goes' : 'It goes'} on by itself about ${ge(first)}. To have it sooner: another account in HQ.` : 'Nobody knows when they are back. HQ → AI accounts shows each.'] : []),
  ].join(' ');
  return [{ key: 'accounts', name: 'AI accounts', level: stopped.length ? 'red' : 'orange', text: say((o) => o.why), plain: say((o) => o.plain) }];
}

/** Held back on purpose until GPT's week allows it: no alarm for a day. */
const gptWaits = (q: QueueView): boolean => q.cause === 'accounts' && q.gptWeek === true;
const gptWaitsSays = (q: QueueView): string => `${q.name}: ${many(q.waiting, ['job waits', 'jobs wait'])} for GPT's week since ${ge(q.since)}`;

/** Pure: what a person must hear of. Each has one key for as long as it lasts, so it is said once. */
export function alarmsOf(b: Omit<OutputBoard, 'alarms' | 'at' | 'countedAt' | 'notRead' | 'unknown'>, makers: readonly MakerView[], now: Date, gpt: GptWait | null = null): Alarm[] {
  const outputs = b.outputs.flatMap((o): Alarm[] => {
    const alarm = (key: string, level: Alarm['level'], say: (why: string) => string): Alarm => ({ key: `${key}:${o.key}`, name: o.name, level, text: say(o.why), plain: say(o.plain) });
    const stock = o.want !== null && o.have !== null ? ` ${o.have} of ${many(o.want, o.unit)} ready.` : '';
    const gaps = [...(o.gaps?.today ? [alarm('today', 'red', () => `${o.name}: today has no round, players find nothing`)] : []), ...(o.gaps?.holes.length ? [alarm('hole', 'red', () => `${o.name}: ${holeWords(o.gaps!.holes)}`)] : [])];
    if (gaps.length) return gaps;
    // A person can do his part also while HQ is paused. What HQ makes itself cannot come then, and the pause is said.
    if (o.state === 'person') return [alarm('person', 'orange', (why) => `${o.name}: ${why} since ${ge(o.since!)}`)];
    if (o.noAccount) return [];
    return o.state === 'stopped' && !(b.paused && o.byHq) ? [alarm('output', o.calm ? 'orange' : 'red', (why) => `${o.name}: nothing new since ${ge(o.since!)}.${stock} ${why}`)] : [];
  });
  const gone = b.paused ? null : gpt;
  // Said once, with what it means: not again as an account and as an agent.
  const askGpt = (account: string) => {
    const said = [
      ...(gone!.alone ? [`${many(gone!.alone, ['new question was', 'new questions were'])} checked by Claude alone`] : []),
      ...(gone!.waiting ? [`${many(gone!.waiting, ['new question waits', 'new questions wait'])} for the fact check`] : []),
    ];
    return `${account} ${gone!.what}: ${said.join(' and ')} since ${ge(gone!.since)}. ${gone!.todo}`;
  };
  const questions: Alarm[] = gone ? [{ key: 'gpt-gone', name: 'New questions', level: 'red', text: askGpt(`GPT's account${gone.names.map((n) => ` ${n}`).join(',')}`), plain: askGpt("GPT's account") }] : [];
  const seats = b.seats.filter((s) => seatIsAlarm(s, now) && !gone?.seats.includes(s.id)).map((s): Alarm => {
    const rest = `${s.state === 'refused' ? 'is refused: somebody must log in again' : 'is empty'}${s.since ? ` since ${ge(s.since)}` : ''}.${s.backAt ? ` Back ${ge(s.backAt)}.` : ''}${s.waiting ? ` ${many(s.waiting, ['job waits', 'jobs wait'])}.` : ''}`;
    return { key: seatKey(s.id), name: s.name, level: 'red', text: `AI account ${s.name} ${rest}`, plain: `One ${aiName(s.provider)} account ${rest}` };
  });
  // GPT's own alarm says it of the fact check that waits for an account. What else is wrong with it is said as always.
  const waits = b.paused ? [] : b.queues.filter((q) => !(gone && (q.cause === 'accounts' || q.cause === 'login') && q.kinds.length > 0 && q.kinds.every((k) => k === 'fact_check')));
  const queues = waits.filter((q) => q.cause !== 'accounts' && q.cause !== 'login').map((q): Alarm => {
    const say = (why: string) => `${q.name}: ${many(q.waiting, ['job waits', 'jobs wait'])}, the oldest since ${ge(q.since)}. ${why}`.trim();
    return { key: `queue:${q.agent}`, name: q.name, level: q.cause === 'worker' ? 'red' : 'orange', text: say(q.why), plain: say(q.plain) };
  });
  const late = waits.filter((q) => gptWaits(q) && now.getTime() - Date.parse(q.since) > DAY);
  if (late.length) queues.push({ key: 'gpt-week', name: 'Work for GPT', level: 'orange', ...same(`For more than a day: ${late.map(gptWaitsSays).join('. ')}`) });
  const accounts = accountsAlarm(waits.filter((q) => q.cause === 'accounts' && !gptWaits(q)), b.paused ? [] : b.outputs.filter((o) => o.state === 'stopped' && o.noAccount), b.paused ? null : b.accountsEased);
  const lists = b.lists.games.filter((l) => l.wrong).map((l): Alarm => ({ key: `list:${l.key}:${l.kind}`, name: l.name, level: 'red', ...same(`${l.name}: new days are still made with an old list of names. The newest is ${l.newest}, and ${many(l.days, ['coming day is', 'coming days are'])} not on it`) }));
  const { unfinished: open, lacks } = b.lists;
  if (lacks) lists.push({ key: 'list:lacks', name: 'List of footballers', level: 'red', ...same(lacks.list ? `No list of footballers has all its Russian, Greek and Arabic names. New days stay on ${lacks.list} (${lacks.games.join(', ')})` : `No list of footballers has all its Russian, Greek and Arabic names, so no new days come (${lacks.games.join(', ')})`) });
  // Loaded in steps: a day is plenty to finish it.
  else if (open && now.getTime() - Date.parse(open.at) > DAY) lists.push({ key: 'list:unfinished', name: 'List of footballers', level: 'orange', ...same(`The list of footballers ${open.id} lacks its Russian, Greek or Arabic names since ${ge(open.at)}, so no game takes it`) });
  const said = new Set(b.outputs.filter((o) => o.state === 'stopped').map((o) => MAKER_OF[o.key]));
  const stands = makers.flatMap((m): Alarm[] => {
    const hung = makerHung(m, now);
    if (hung) {
      return [{ key: `maker-hung:${m.id}`, name: m.name, level: m.live ? 'red' : 'orange', ...same(`${m.name}: still running since ${ge(hung)} (possible hang)`) }];
    }
    const since = said.has(m.id) ? null : makerStands(m, now);
    if (since) {
      const say = (why: string) => `${m.name}: no good run since ${ge(since)}. ${why}`;
      return [{ key: `maker:${m.id}`, name: m.name, level: m.live ? 'red' : 'orange', text: say(m.says || 'It says nothing'), plain: say(ASK_HQ) }];
    }
    const quiet = said.has(m.id) ? null : makerOutputSilent(m, now);
    if (quiet) {
      const msg = `${m.name}: no useful output since ${ge(quiet.since)} (limit ${quiet.maxDays} days)`;
      return [{ key: `maker-quiet:${m.id}`, name: m.name, level: m.live ? 'red' : 'orange', ...same(msg) }];
    }
    return [];
  });
  const repeated = repeatsLevel(b.repeats, b.repeatSample);
  const repeats: Alarm[] = repeated ? [{ key: 'repeats:bank', name: 'Repeated questions', level: repeated, ...same(`${repeatsInGames(b.repeats, b.repeatSample) ?? ''}. ${repeatsTodo(b.repeats, b.repeatSample)}`) }] : [];
  const poolAlarms: Alarm[] = b.roomPools ? roomPoolAlarms(b.roomPools) : [];
  const dailyPoolAlerts: Alarm[] = b.dailyPools ? dailyPoolAlarms(b.dailyPools) : [];
  const trebleUnplaced = b.trebleStale?.unplaced ?? [];
  const trebleStaleAlarms: Alarm[] = [
    ...(b.trebleStale && b.trebleStale.moved.length > 0
      ? [{
          key: 'treble-stale-men',
          name: 'Football Treble',
          level: (b.trebleStale.moved.length >= 3 ? 'red' : 'orange') as 'red' | 'orange',
          ...same(
            `Football Treble: ${many(b.trebleStale.moved.length, ['footballer on sale changed club', 'footballers on sale changed club'])} (${b.trebleStale.moved.slice(0, 3).map((m) => `${m.name}: ${m.club} → ${m.nowClub}`).join(', ')}${b.trebleStale.moved.length > 3 ? `, and ${b.trebleStale.moved.length - 3} more` : ''}). Send a new list in HQ`,
          ),
        }]
      : []),
    ...(trebleUnplaced.length > 0
      ? [{
          key: 'treble-unplaced-clubs',
          name: 'Football Treble',
          level: 'orange' as const,
          ...same(
            `Football Treble: could not check: ${trebleUnplaced.slice(0, 3).map((u) => (u.otherClub ? `${u.name} (${u.club} / ${u.otherClub})` : `${u.name} (${u.club})`)).join(', ')}${trebleUnplaced.length > 3 ? `, and ${trebleUnplaced.length - 3} more` : ''}`,
          ),
        }]
      : []),
  ];
  const w = b.tooManyWrong;
  // Said once, for as long as it lasts: the key stays while the number moves.
  const wrongDays: Alarm[] = w ? [{ key: 'hurt-days', name: 'Stored days', level: 'red', ...same(`${w.days} stored days are called wrong at once, more than ${w.most} (${w.games.map((g) => `${g.label} ${g.days}`).join(', ')}). Then the facts are wrong and not the days, so HQ changes none of them by itself. A person has to look: HQ → Content, old mistakes in stored days`) }] : [];
  const factStopped: Alarm[] = (b.factStops ?? []).map((s) => ({ key: `hurt-days:${s.game}`, name: s.label, level: 'red', ...same(`${s.why}. HQ changes no days of this game by itself. A person has to look: HQ → Content, old mistakes in stored days`) }));
  const blind: Alarm[] = (b.blindDays ?? []).map((g) => ({ key: `hurt-days:unread:${g.game}`, name: g.label, level: 'orange', ...same(`${g.label}: the football database's check said nothing about ${g.unread} of its ${g.days} stored days at the last look, so no old mistake in them can be found. Its night job has to send what it finds (POST /api/v1/agent/makers/fact-days)`) }));
  const unlooked: Alarm[] = (b.unlookedDays ?? []).map((g) => ({ key: `hurt-days:unlooked:${g.game}`, name: g.label, level: 'orange', ...same(`${g.label}: ${g.failed ? 'the look at its stored days failed tonight' : 'its stored days were not looked at tonight'}, so an old mistake in them is not found. HQ → Content, old mistakes in stored days`) }));
  const pause: Alarm[] = b.paused ? [{ key: 'paused', name: 'HQ', level: 'orange', ...same('HQ is paused, so no agent makes anything') }] : [];
  return [...pause, ...wrongDays, ...factStopped, ...blind, ...unlooked, ...questions, ...outputs, ...lists, ...repeats, ...poolAlarms, ...dailyPoolAlerts, ...trebleStaleAlarms, ...accounts, ...seats, ...queues, ...stands].sort((a, z) => Number(z.level === 'red') - Number(a.level === 'red'));
}

/** Kick Off's shortage takes the database a while to count, and the lists read every room: not more often. */
const SUPPLY_MS = 2 * HOUR;
/** Each read on its own, and all of them together: whoever opens the page does not wait longer. */
const parts = partsKeeper({ eachMs: READ_MS, allMs: 45_000 });
type Look = ReturnType<typeof parts.look>;

/** The slow numbers, each on its own and with its own time. */
async function readSupply(look: Look, today: string) {
  const slow = { freshMs: SUPPLY_MS };
  const types = await look.read('types', 'what the Daily Challenges are short of', async (ms) => [...(await bounded((tx) => dailyTypes.byKind(tx), ms)).values()].reduce((n, k) => n + k.waiting, 0), slow);
  const goals = await look.read('goals', 'the goals without a drawing', (ms) => bounded((tx) => goalBoards.undrawnCount(tx), ms), slow);
  const kickOff = await look.read('kick-off', 'what Kick Off is short of', (ms) => bounded(readShortage, ms), slow);
  const lists = await look.read('lists', 'the lists of names', (ms) => bounded((tx) => checkLists(today, tx), ms), slow);
  // The comparing runs in small steps outside the database.
  const repeats = await look.read('repeats', 'repeated questions', async (ms) => { const at = await databaseNow(); return countGamesAndPages(await bounded(readBankQuestions, ms), at); }, slow);
  const repeatSample = await look.read('repeat-sample', 'the weekly reading for repeats', (ms) => bounded((tx) => readRepeatSample(tx, today), ms), slow);
  const roomPools = await look.read('room-pools', 'the stock of the rooms', (ms) => bounded(readRoomPools, ms), slow);
  const trebleStale = isRoomGameEnabled('football_treble') ? await look.read('treble-stale', 'footballers of Football Treble who moved', (ms) => bounded((tx) => trebleMen.staleClubs(tx, today), ms), slow) : undefined;
  const dailyPools = await look.read('daily-pools', 'the stock of Missing XI and Pass Chain', (ms) => readDailyPoolHealth((fn) => bounded(fn, ms)), slow);
  const short = await look.read('short-games', 'questions left for one game', (ms) => bounded(shortGames, ms), slow);
  const languages = await look.read('game-languages', 'translations in games', (ms) => bounded((tx) => missingGameLanguages(tx, today), ms), slow);
  const at = [types, goals, kickOff, lists].flatMap((p) => (p ? [p.at.getTime()] : []));
  return { supplyAlarms: [...(short?.value ?? []), ...(languages?.value ?? [])], types, goals, kickOff, lists: lists?.value, repeats: repeats?.value, repeatSample: repeatSample?.value, roomPools: roomPools?.value, trebleStale: trebleStale?.value, dailyPools: dailyPools?.value, oldest: at.length ? new Date(Math.min(...at)) : null };
}

/** Since when each is short. The board opens also when that cannot be noted: then what was noted before counts. */
const noteShort = (name: string, keys: readonly string[], unsure: readonly string[], readAt: Date): Promise<Map<string, Date>> => shortly(async (tx) => {
  // What could not be read is neither short nor well again: what was noted of it stays.
  const before = unsure.length ? await sinceWhen(tx, name) : null;
  return noteSince(tx, name, [...keys, ...unsure.filter((k) => before!.has(k))], readAt);
}).catch(async (error: unknown) => {
  logger.warn({ err: error, name }, 'Since when something is short could not be noted');
  return shortly((tx) => sinceWhen(tx, name));
});

/** How many days before a Monday show its questions have to be new: writing and reviewing ten takes a day or two. */
const SHOW_DAYS_BEFORE = 5;
/** What is wrong with the next Monday show's questions, or null: its pack asks what the daily asked, or it has none and too few new ones are left to make it. */
export async function readShowQuestions(tx: Db, now: Date): Promise<string | null> {
  const over = await tx<Array<{ day: string }>>`
    SELECT config->>'event_date' AS day FROM wl_tournaments WHERE config->>'event_slug' = 'orshabatoba' AND config ? 'event_date' AND status IN ('completed', 'cancelled', 'voided')`;
  const done = new Set(over.map((r) => r.day));
  // The show's own calendar, in Georgian time: the first Monday whose show is still to come. One nobody started is over
  // as well: the server cancels it on the next Monday at 00:00 and makes a new pack.
  let week = wlHostRunWeek(now.getTime());
  while (done.has(week.eventDate) || Date.parse(wlHostRunShowAt(week.eventDate)) < now.getTime()) week = wlHostRunWeek(week.entryClosesAtMs);
  const monday = week.eventDate;
  const left = Date.parse(wlHostRunShowAt(monday)) - now.getTime();
  if (left > SHOW_DAYS_BEFORE * DAY) return null;
  const said = `The show of Monday ${monday.slice(8)}.${monday.slice(5, 7)}.`;
  const asked = await askedBefore(tx as never);
  const [pack] = await tx`SELECT 1 FROM wl_show_packs WHERE slug = 'orshabatoba' AND event_date = ${monday}::date`;
  if (!pack) {
    const free = await newQuestions(tx as never, asked);
    return free >= 10 ? null : `${said} has no questions yet and only ${free} of 10 new ones are left. Without more it repeats questions of the daily Longshot`;
  }
  // A show nobody started asked nobody anything: its questions may be stored for the next one.
  const unplayed = new Set((await tx<Array<{ day: string }>>`
    SELECT config->>'event_date' AS day FROM wl_tournaments WHERE config->>'event_slug' = 'orshabatoba' AND config ? 'event_date' GROUP BY 1 HAVING bool_and(qualifier_starts_at IS NULL)`).map((r) => r.day));
  // By what they ask, as the show and the days are held against each other: a pack loaded by hand may carry no ids.
  const shown = asked.filter((a) => a.show === monday).map((a) => a.print);
  const again = (await repeatsAmong(shown, asked.filter((a) => a.show !== monday && !(a.show && unplayed.has(a.show))))).size;
  return again ? `${said} repeats ${again} of ${shown.length} questions of the daily Longshot or an earlier show. Store new ones before the host starts` : null;
}
const CHECK_NAMES: Record<string, string> = { bank: 'Question Checker', zone_match: 'Kick Off daily check' };
/** The checks of live questions that switched themselves off: off, and the last round is the one that did it. A person's "off" is no alarm. */
export async function readStoppedChecks(tx: Db): Promise<Array<{ game: string; name: string; at: string; error: string }>> {
  const rows = await tx<Array<{ game: string; at: Date; error: string | null }>>`
    SELECT r.game, r.finished_at AS at, r.error FROM unnest(${Object.keys(CHECK_NAMES)}::text[]) g(game)
      JOIN harness.policies p ON p.key = 'content_check.' || g.game || '.on' AND p.value = 'false'::jsonb
      JOIN LATERAL (SELECT * FROM harness.content_rounds c WHERE c.game = g.game ORDER BY c.number DESC LIMIT 1) r ON r.status = 'held' AND p.updated_at <= r.finished_at
     ORDER BY r.game`;
  return rows.map((r) => ({ game: r.game, name: CHECK_NAMES[r.game]!, at: r.at.toISOString(), error: (r.error ?? '').slice(0, 200) }));
}

/** A day this far away may be missing between two others for so long: a good day went where players needed one (harness.days.spare.ts), and HQ makes a new one here. */
const FAR_HOLE_DAYS = 7;
const FAR_HOLE_MS = DAY;
/** Pure: the holes a person must hear of. `since`: when each was seen first. */
export const holesToSay = (holes: readonly string[], since: ReadonlyMap<string, Date>, today: string, now: Date): string[] => {
  const far = new Date(Date.parse(`${today}T00:00:00Z`) + FAR_HOLE_DAYS * DAY).toISOString().slice(0, 10);
  return holes.filter((d) => d < far || now.getTime() - (since.get(d)?.getTime() ?? now.getTime()) > FAR_HOLE_MS);
};

/** Days still to come that are stored with a weak puzzle, because no good day was left to take their place. */
export async function readWeakDays(tx: Db, today: string): Promise<Array<{ game: string; label: string; days: string[] }>> {
  const games = await tx<Array<{ game: string; kept: string[] }>>`
    SELECT game, array_agg(DISTINCT k->>'day') AS kept FROM harness.day_readings CROSS JOIN LATERAL jsonb_array_elements(result->'kept') AS k
     WHERE status = 'done' AND created_at > now() - interval '45 days' AND jsonb_array_length(coalesce(result->'kept', '[]')) > 0 AND k->>'day' >= ${today} GROUP BY 1 ORDER BY 1`;
  const out: Array<{ game: string; label: string; days: string[] }> = [];
  for (const { game, kept } of games) {
    const maker = makerOf(game);
    const days = maker ? [...await daysWithWeak(game, maker.table, kept, tx)].sort() : [];
    if (days.length) out.push({ game, label: maker!.label, days });
  }
  return out;
}

/** The servers' rounds that start the work: every half hour, and every three minutes. Two of the long ones, and time for it to run. */
const ROUND_GONE_MS = 90 * 60_000;
const STEP_BROKEN_MS = HOUR;
const serverStart = new Date(performance.timeOrigin);
type Round = Awaited<ReturnType<typeof roundState>>;
/** Pure: nothing waits when nothing is started, so the rounds that start it are watched themselves. `up`: since when this server runs; before that nobody may have been there to make a round. */
export function roundAlarms(rounds: ReadonlyArray<Round>, up: Date, now: Date): Alarm[] {
  const ago = (at: Date) => now.getTime() - at.getTime();
  const gone = rounds.flatMap((r) => (r && Math.min(ago(r.at), ago(up)) > ROUND_GONE_MS ? [r.at] : [])).sort((a, b) => a.getTime() - b.getTime())[0];
  const broken = rounds.flatMap((r) => [...(r?.broken ?? [])]).filter(([, at]) => ago(at) > STEP_BROKEN_MS).sort(([, a], [, b]) => a.getTime() - b.getTime());
  return [
    ...(gone ? [{ key: 'rounds', name: 'HQ', level: 'red' as const, ...same(`HQ's servers have started no new work since ${ge(gone)}: their round does not come to its end. Restart the backend servers one after the other`) }] : []),
    ...(broken.length ? [{ key: 'round-steps', name: 'HQ', level: 'orange' as const, ...same(`Fails in every round of HQ's servers since ${ge(broken[0]![1])}: ${broken.map(([what]) => what).join('; ')}. Nothing new comes of it. The log of the backend servers shows the error`) }] : []),
  ];
}

async function look(now: Date): Promise<OutputBoard> {
  const today = releaseDay(now);
  const it = parts.look(today);
  // One after another, the quick ones first: players' reads come before these.
  const read = async <T>(key: string, name: string, run: (tx: Db) => Promise<T>) => (await it.read(key, name, (ms) => bounded(run, ms)))?.value;
  const switches = await read('switches', 'what is switched on', async (tx) => ({
    policies: await tx<Array<{ key: string; value: unknown; updated_at: Date }>>`SELECT key, value, updated_at FROM harness.policies WHERE key ~ '^(days|classic\\.kick_off|types|goals|duels|refusals|content_write)\\.'`,
    paused: (await tx<Array<{ paused: boolean }>>`SELECT paused FROM harness.settings WHERE id`)[0]?.paused ?? false,
  }));
  const runway = await read('runway', 'how long the daily games last', (tx) => dailyRunway(now, tx, { library: false }));
  const days = await read('days', 'the stored days', (tx) => readDays(tx, today));
  const lines = await read('lines', 'when something new last came', readLines);
  // Without any of these there is no answer at all, and an empty one would say that nothing stands still.
  if (!switches && !runway && !days && !lines) throw new ExternalServiceError('What stands still could not be read');
  const seatRows = await read('seats', 'the AI accounts', readSeats);
  const agents = await read('agents', 'the agents', (tx) => readAgents(tx, now));
  const work = await read('work', 'the work that waits', (tx) => readKinds(tx, now));
  const idle = await read('idle', 'whether anything gets done', (tx) => readIdle(tx, now));
  const questionsWait = await read('questions-wait', 'the questions that wait for GPT', (tx) => readQuestionsWait(tx, now));
  const men = await read('treble', 'the footballers of Football Treble', (tx) => trebleMen.standing(tx));
  const lastLook = await read('last-look', 'the last look at new questions', readLastLook);
  // Switched off, nobody looks at the stored days, and an old list says nothing.
  const wrongDays = await read('hurt-days', 'old mistakes in stored days', async (tx) => ((await tx`SELECT 1 FROM harness.policies WHERE key = 'hurt.auto' AND value = 'true'::jsonb`).length ? { many: await tooMany(tx, now), stops: await factStops(tx, now), ...(await blindGames(tx, now)) } : null));
  const rounds = await read('rounds', 'the rounds that start the work', async (tx) => [await roundState(tx, ROUNDS.half), await roundState(tx, ROUNDS.quick)]);
  const weakDays = await read('weak-days', 'stored days with a weak puzzle', (tx) => readWeakDays(tx, today));
  const checks = await read('checks', 'the checks of live questions', readStoppedChecks);
  const noStep = await read('no-step', 'the refused answers nobody works on', (tx) => readNoStep(tx, now));
  const checkWindows = config.NODE_ENV === 'prod' && onSeat() ? await read('check-seat', 'the account of the live answer check', (tx) => readCheckSeat(tx, cardOfSeat())) : null;
  const stopped = await read('copies', 'the copies in Kick Off', (tx) => kickOffCopies.alarm(tx));
  const makers = (await it.read('makers', 'the programs outside HQ', () => makersService.list(now)))?.value;
  const library = await read('sky', 'the questions of Sky Shot', (tx) => skyShotLibrary(tx, now));
  const ideas = await read('local-ideas', 'the ideas for the local questions', (tx) => ideasMissing(tx));
  const show = await read('show', 'the questions of the Monday show', (tx) => readShowQuestions(tx, now));
  const untried = await read('sky-untried', 'the questions of Sky Shot nobody tried', (tx) => untriedSkyDays(tx, now));
  const stock = await readSupply(it, today);
  /** What each line rests on: without it the line is not known. */
  const rests: Record<string, readonly unknown[]> = {
    ...Object.fromEntries(PLAYED.map((g) => [g.key, [switches, runway, days, ...(g.key === 'sky-shot' ? [library] : [])]])),
    'kick-off': [switches, lines, stock.kickOff], 'daily-challenges': [switches, lines, stock.types], 'guess-the-goal': [switches, lines, stock.goals], 'sky-shot-questions': [lines, runway, library],
    'refused-answers': [switches, lines], duels: [switches, lines], 'football-treble': [men],
  };
  const isKnown = (key: string) => (rests[key] ?? [lines]).every((p) => p !== undefined);
  const policies = switches?.policies ?? [];
  const policy = new Map(policies.map((p) => [p.key, p.value]));
  const setAt = new Map(policies.map((p) => [p.key, p.updated_at]));
  const on = (key: string) => policy.get(key) === true;
  const line = new Map((lines ?? []).map((l) => [l.key, l]));
  const maker = new Map((makers?.makers ?? []).map((m) => [m.id, m]));
  const words = (id: string | undefined) => { const m = id ? maker.get(id) : undefined; return m && m.state !== 'ok' && m.says ? m.says : ''; };
  const base = { have: null, want: null, waiting: 0, waitingSince: null, turnedDown: 0, jobsDone: 0, jobsFailed: 0, agents: [], byHq: false, says: '', on: true } satisfies Partial<Evidence>;

  const daily = PLAYED.filter((g) => isKnown(g.key)).map((g): Evidence => {
    const row = runway!.find((r) => r.key === g.key)!;
    const d = days!.get(g.key);
    const want = wantedDays(g.key, row, policy.get(`days.${g.key}.ahead`), today);
    // Too few questions for one more day of Sky Shot is said of its questions, below.
    const waits = g.key === 'sky-shot' && Boolean(library) && library!.unused < KICKS_PER_DAY;
    return {
      ...base, key: g.key, name: NAMES[g.key] ?? g.label, unit: ['day', 'days'], quietHours: 36, lastAt: d?.last ?? null, have: row.daysLeft, want, wantedSince: waits ? null : shortSince(row.daysLeft, want, today, latest(setAt.get(`days.${g.key}.ahead`) ?? null, setAt.get(`days.${g.key}.store`) ?? null)),
      waiting: d?.open ?? 0, waitingSince: d?.oldest ?? null, turnedDown: d?.down ?? 0, agents: DAY_AGENTS[g.key] ?? [], byHq: !(g.key in MAKER_OF), maker: MAKER_OF[g.key], says: words(MAKER_OF[g.key]),
      on: hqMakesDays(g.key, policy.get(`days.${g.key}.store`)),
    };
  });
  const [kick, types, goals, person, refused, ttt, duels, sky] = ['kick-off', 'types', 'goals', 'goals-person', 'refused', 'ttt', 'duels', 'sky'].map((k) => line.get(k));
  const skyDays = runway?.find((r) => r.key === 'sky-shot');
  const skyWant = skyDays ? skyQuestionsWanted(skyDays.daysLeft, wantedDays('sky-shot', skyDays, policy.get('days.sky-shot.ahead'), today), library?.unused ?? 0) : null;
  const wants: Record<string, boolean> = {
    'kick-off': (on('classic.kick_off.on') || on('content_write.zone_match.on')) && ((stock.kickOff?.value ?? 0) > 0 || (kick?.waiting ?? 0) > 0),
    'daily-challenges': on('types.on') && ((stock.types?.value ?? 0) > 0 || (types?.waiting ?? 0) > 0),
    'guess-the-goal': on('goals.on') && ((stock.goals?.value ?? 0) > 0 || (goals?.waiting ?? 0) > 0),
    'sky-shot-questions': skyWant !== null,
    'football-grid': (ttt?.waiting ?? 0) > 0,
    'refused-answers': on('refusals.on') && (refused?.waiting ?? 0) > 0,
    duels: on('duels.past_days'),
    'football-treble': isRoomGameEnabled('football_treble') && !men?.last,
  };
  // The slow numbers were read earlier than the rest, each at its own time and on every server at another: so each has its own note.
  const slow: Record<string, Date | undefined> = { 'kick-off': stock.kickOff?.at, 'daily-challenges': stock.types?.at, 'guess-the-goal': stock.goals?.at };
  const short = new Map<string, Date>();
  const note = async (name: string, keys: readonly string[], readAt: Date) => {
    const kept = await it.read(name, 'since when something is short', () => noteShort(name, keys.filter((k) => wants[k] && isKnown(k)), keys.filter((k) => !isKnown(k)), readAt));
    for (const [k, at] of kept?.value ?? []) short.set(k, at);
  };
  for (const [key, readAt] of Object.entries(slow)) if (readAt) await note(`short.${key}`, [key], readAt);
  await note('short', Object.keys(wants).filter((k) => !(k in slow)), now);
  const of = (key: string, l: LineRow | undefined, more: Omit<Evidence, keyof typeof base | 'key' | 'lastAt' | 'wantedSince'> & Partial<Evidence>): Evidence => ({
    ...base, key, lastAt: l?.last ?? null, waiting: l?.waiting ?? 0, waitingSince: l?.oldest ?? null, turnedDown: l?.down ?? 0,
    wantedSince: wants[key] ? (l?.begun ?? short.get(key) ?? now) : null, ...more,
  });
  const pools: Evidence[] = [
    of('kick-off', kick, { name: 'Kick Off', unit: ['question', 'questions'], quietHours: 36, on: on('classic.kick_off.on') || on('content_write.zone_match.on'), byHq: true, agents: ['content-planner', 'question-maker', 'quality-judge', 'fact-checker', 'localizer', 'locale-checker'] }),
    of('daily-challenges', types, { name: 'Daily Challenges', unit: ['question', 'questions'], quietHours: 48, on: on('types.on'), byHq: true, agents: ['quality-reader', 'answer-checker-claude', 'fact-checker', 'localizer', 'locale-checker'] }),
    of('guess-the-goal', goals, { name: 'Guess the Goal', unit: ['goal', 'goals'], quietHours: 72, on: on('goals.on'), byHq: true, agents: ['goal-analyst', 'goal-checker', 'fact-checker'], forPerson: person?.waiting && person.oldest ? { n: person.waiting, since: person.oldest } : null }),
    of('sky-shot-questions', sky, { name: 'Sky Shot questions', unit: ['question', 'questions'], quietHours: SKY_QUIET_HOURS, calm: (skyDays?.daysLeft ?? 0) >= SKY_CALM_DAYS, have: library?.unused ?? 0, want: skyWant, maker: 'sky-shot-live', says: words('sky-shot-live'), atWork: library?.builder?.running ?? false, waiting: library?.drafts ?? 0 }),
    of('football-grid', ttt, { name: 'Tic Tac Toe answers', unit: ['answer', 'answers'], quietHours: 96, maker: 'ttt-morning-live', says: words('ttt-morning-live') }),
    of('refused-answers', refused, { name: 'Answers players typed', unit: ['answer', 'answers'], quietHours: 48, on: on('refusals.on'), byHq: true, agents: ['refusal-reader-codex', 'refusal-reader-claude'], maker: 'refused-answers', says: words('refused-answers') }),
    { ...base, key: 'football-treble', name: 'Football Treble', unit: ['list of footballers', 'lists of footballers'], maker: 'treble-men', on: isRoomGameEnabled('football_treble'), agents: ['quality-reader'],
      // Without a list nobody can start a match, so that is said at once.
      quietHours: men?.last ? 72 : 0, lastAt: men?.last ?? null, have: men?.last ? 1 : 0, want: 1, waiting: men?.waiting ? 1 : 0, waitingSince: men?.waiting?.since ?? null, says: men?.waiting?.says || words('treble-men'),
      forPerson: men?.waiting?.forPerson ? { n: 1, since: men.waiting.since } : null, wantedSince: men?.last ? men.waiting?.since ?? null : short.get('football-treble') ?? now },
    of('duels', duels, { name: 'Friend duels', unit: ['round', 'rounds'], quietHours: 72, on: on('duels.past_days') }),
    ...([['auction', 'Auction', 'footballer'], ['closest-wins', 'Closest Wins', 'question'], ['monday-show', 'Monday show', 'show']] as const)
      .map(([key, name, one]) => of(key, line.get(key), { name, unit: [one, `${one}s`], quietHours: 0, noAim: true })),
  ];

  const found = [...daily, ...pools.filter((e) => isKnown(e.key))];
  const kinds: Record<string, readonly string[]> = { 'kick-off': KICK_OFF_JOBS, 'daily-challenges': TYPE_JOBS, 'guess-the-goal': GOAL_JOBS, pistas: ROUND_JOBS, minuto: ROUND_JOBS };
  const ask = found.filter((e) => kinds[e.key]).map((e) => ({ line: e.key, kinds: kinds[e.key]!, game: e.key in DAY_AGENTS ? e.key : null, at: e.lastAt ?? new Date(now.getTime() - 14 * DAY) }));
  const ended = await read('jobs', 'the jobs that ended', (tx) => readJobs(tx, ask));
  const jobs = new Map((ended ?? []).map((j) => [j.line, j]));
  /** Why it stands still is not told from what is missing. */
  const blind = (e: Evidence) => (e.agents.length > 0 && !(seatRows && agents)) || (kinds[e.key] !== undefined && !ended) || (e.maker !== undefined && !makers);

  const without = agents && seatRows ? seatsDown(agents, seatRows, now) : new Map<string, SeatRow[]>();
  const waits = new Map<string, number>();
  for (const a of agents ?? []) for (const s of without.get(a.slug) ?? []) waits.set(s.id, (waits.get(s.id) ?? 0) + a.queued);
  const seats = (seatRows ?? []).map((s) => seatView(s, waits.get(s.id) ?? 0, now));
  const down = new Map([...without].map(([slug, mine]): [string, Why] => [slug, seatWords(mine.map((s) => seats.find((v) => v.id === s.id)!))]));

  const gaps = new Map(PLAYED.flatMap((g) => { const d = days?.get(g.key); return d && !DEALS_ITSELF.has(g.key) ? [[g.key, gapsOf(d.stored ?? [], today, d.playable, g)] as const] : []; }));
  const stores = (key: string) => hqMakesDays(key, policy.get(`days.${key}.store`));
  const holes = [...gaps].flatMap(([key, g]) => (stores(key) ? g.holes.map((d) => `${key} ${d}`) : []));
  const holesSince = days ? (await it.read('holes', 'since when a day is missing', () => noteShort('holes', holes, [], now)))?.value : undefined;
  for (const [key, g] of gaps) if (stores(key)) gaps.set(key, { ...g, holes: holesToSay(g.holes, new Map(g.holes.flatMap((d) => { const at = holesSince?.get(`${key} ${d}`); return at ? [[d, at] as const] : []; })), today, now) });
  const outputs = found.map((e) => outputOf({ ...e, says: e.says || (blind(e) ? 'Why could not be read just now' : ''), jobsDone: jobs.get(e.key)?.done ?? 0, jobsFailed: jobs.get(e.key)?.failed ?? 0 }, down, now, gaps.get(e.key)));
  const stuck = work && seatRows && !switches?.paused ? stuckLines(work.kinds, work.machine, seatRows, now) : null;
  const noAccount = outputs.some((o) => o.state === 'stopped' && o.noAccount);
  // Since when each of these is so. What could not be read changes nothing of it.
  const calm = stuck && (await it.read('queues', 'since when work waits', async () => {
    const said = steady(stuck, await shortly((tx) => sinceWhen(tx, 'queues')), noAccount, now);
    return steady(stuck, await noteShort('queues', said.keys, [], now), noAccount, now);
  }))?.value;
  const queues = stuck
    ? (calm?.shown ?? stuck.filter((l) => l.cause !== 'turn')).map(({ key, name, waiting, since, cause, backAt, kinds: of, why, gptWeek }): QueueView => ({ agent: key, name, waiting, since: since.toISOString(), cause, backAt: backAt?.toISOString() ?? null, kinds: of, ...(gptWeek && { gptWeek }), ...queueWhy(same(why)) }))
    : [];
  if (lastLook?.oldest && now.getTime() - lastLook.oldest.getTime() > LAST_LOOK_MS) {
    queues.push({ agent: 'last-look', name: 'New questions, last look', waiting: lastLook.waiting, since: lastLook.oldest.toISOString(), cause: 'stands', backAt: null, kinds: [], ...queueWhy(same('They are finished, but nobody could look whether the game asks the same already')) });
  }
  const names = new Map([...PLAYED.map((g) => [g.key, NAMES[g.key] ?? g.label] as const), ...pools.map((e) => [e.key, e.name] as const)]);
  const unknown = [...names].filter(([key]) => !isKnown(key)).map(([key, name]) => ({ key, name }));
  const board = { paused: switches?.paused ?? false, outputs, seats, queues, waits: queues.filter(gptWaits).map(gptWaitsSays), accountsEased: calm?.eased?.toISOString() ?? null, notRead: it.notRead, unknown, lists: stock.lists ?? { games: [], unfinished: null, lacks: null }, repeats: stock.repeats, repeatSample: stock.repeatSample, repeatsSaid: repeatsSaid(stock.repeats, stock.repeatSample), roomPools: stock.roomPools, trebleStale: stock.trebleStale, dailyPools: stock.dailyPools, tooManyWrong: wrongDays?.many ?? null, factStops: wrongDays?.stops ?? [], blindDays: wrongDays?.blind ?? [], unlookedDays: wrongDays?.unlooked ?? [] };
  const alarms = alarmsOf(board, makers?.makers ?? [], now, questionsWait ? gptWait(questionsWait, now) : null);
  const nothing = idle && nothingDone(idle, now);
  // A worker that is gone is red already, and says what to do. "No agent has started" is the same story in orange.
  const all = alarms.findIndex((a) => a.key === 'queue:all');
  if (nothing && alarms[all]?.level !== 'red') {
    if (all >= 0) alarms.splice(all, 1);
    alarms.unshift({ key: 'nothing-done', name: 'All agents', level: 'red', ...same(`Nobody has finished anything for an hour, and ${many(nothing.waiting, ['job waits', 'jobs wait'])} that could run, the oldest since ${ge(nothing.since)}. Look at the worker on the HQ server`) });
  }
  const noIdeas = ideasMissingSays(ideas ?? []);
  if (noIdeas) alarms.push({ key: 'local-ideas', name: 'Local ideas', level: 'orange', ...same(noIdeas) });
  alarms.push(...checkSeatAlarm(checkWindows ?? null, now, ge), ...(noStep ? noStepAlarm(noStep, ge) : []));
  alarms.push(...stock.supplyAlarms);
  if (untried?.length) alarms.unshift({ key: 'sky-untried', name: 'Sky Shot', level: 'red', ...same(`Longshot of ${untried.map((d) => `${d.show ? 'the Monday show, ' : ''}${dayName(d.day)}: ${d.untried} of ${d.of} questions`).join(', ')} not tried yet. The Answer Tester looks for right answers our lists lack, and the day comes before it got there. HQ → Answer Tester: is it on, and do its agents work?`) });
  if (show) alarms.unshift({ key: 'monday-show', name: 'Monday show', level: 'red', ...same(show) });
  if (!board.paused) alarms.push(...roundAlarms(rounds ?? [], serverStart, now));
  for (const w of weakDays ?? []) alarms.push({ key: `weak-day:${w.game}`, name: w.label, level: 'orange', ...same(`${w.label}: ${w.days.map(dayName).join(', ')} ${w.days.length === 1 ? 'has' : 'have'} one weak puzzle. The Day Judge sent it back four times, and no good day was left to take its place. HQ → Content shows the puzzle: change it there, or leave it`) });
  // A check that switched itself off waits for a person, and nothing else tells it.
  for (const c of checks ?? []) alarms.unshift({ key: `check:${c.game}`, name: c.name, level: 'red', ...same(`${c.name}: it switched itself off ${ge(c.at)}, so live questions are not checked again. ${c.error}`) });
  // The round of Kick Off copies has stopped itself: said first.
  if (stopped) alarms.unshift({ key: 'kick-off-copies', name: 'Kick Off', level: 'red', ...same(stopped) });
  return { at: now.toISOString(), countedAt: stock.oldest?.toISOString() ?? null, ...board, alarms: [...alarms, ...notReadAlarm(board)] };
}

const queueWhy = (why: Why): Pick<QueueView, 'why' | 'plain'> => ({ why: why.text, plain: why.plain });

/** Pure: why an agent cannot run, by its accounts. */
export function seatWords(seats: readonly SeatView[]): Why {
  if (!seats.length) return { ...same('It has no AI account'), login: true };
  const back = seats.map((s) => s.backAt).filter((t): t is string => t !== null).sort()[0];
  const login = seats.every((s) => s.state === 'refused');
  const rest = `${login ? (seats.length > 1 ? 'are refused' : 'is refused') : seats.length > 1 ? 'are empty' : 'is empty'}${back ? ` until ${ge(back)}` : ''}`;
  return { text: `AI account ${seats.map((s) => s.name).join(', ')} ${rest}`, plain: `Its ${[...new Set(seats.map((s) => aiName(s.provider)))].join(' and ')} ${seats.length > 1 ? 'accounts' : 'account'} ${rest}`, login };
}

/** Pure: what could not be read just now, in one line: what nobody knows and the games that hang on it, and what is from before, with its time. */
export function notReadAlarm({ notRead, unknown }: Pick<OutputBoard, 'notRead' | 'unknown'>): Alarm[] {
  if (!notRead.length) return [];
  const few = (all: string[]) => { const names = [...new Set(all)]; return `${names.slice(0, 4).join(', ')}${names.length > 4 ? ` and ${names.length - 4} more` : ''}`; };
  const lost = notRead.flatMap((p) => (p.at === null ? [p.name] : []));
  const older = notRead.flatMap((p) => (p.at === null ? [] : [`${p.name} (${ge(p.at)})`]));
  const says = [
    ...(lost.length ? [`Not known just now: ${few(lost)}`] : []), ...(unknown.length ? [`So nobody knows how it stands with ${few(unknown.map((g) => g.name))}`] : []),
    ...(older.length ? [`Could not be read just now, so this is from before: ${few(older)}`] : []), 'HQ reads it again in a few minutes',
  ];
  return [{ key: 'not-read', name: 'HQ', level: 'orange', ...same(says.join('. ')) }];
}

/** Its waits are counted in hours. After a failure it rests, and so it does when something it rests on is missing. */
const REST_MS = 2 * 60_000;
const cache = steadyCache<OutputBoard>((b) => (b.notRead.length ? REST_MS : 10 * 60_000), REST_MS);
/** The day the kept board is about: at 07:00 a new one opens, and yesterday's answer says nothing of it. */
let boardDay = '';
export const output = {
  async board(asked?: Date): Promise<OutputBoard> {
    const today = releaseDay(asked ?? new Date());
    if (today !== boardDay) { cache.clear(); boardDay = today; }
    const { value, old } = await cache.get(async () => {
      const board = await look(asked ?? await databaseNow());
      try {
        const { observe, hqSnapshot } = await import('./harness.evidence.js');
        await observe('hq', hqSnapshot(board), new Date(board.at), !board.notRead.length);
      } catch (err) { logger.warn({ err }, 'HQ alarm history not recorded'); }
      return board;
    });
    // An old answer would say that nothing has changed. HQ and the watch both know what to do with none.
    if (old) throw new ExternalServiceError('What stands still could not be read');
    return value;
  },
  /** What the content watch says on Telegram: no names of accounts, and nothing a program wrote in its own words. */
  async alarms(): Promise<{ at: string; alarms: Array<Pick<Alarm, 'key' | 'name' | 'level' | 'text'>> }> {
    const { at, alarms, notRead } = await output.board();
    // The watch calls an alarm that is gone solved. Any part can raise one, and an older answer does not know what has
    // happened since: unless all of it was read, the watch is told nothing. (The same as when HQ is silent.)
    if (notRead.length) throw new ExternalServiceError('Not everything that stands still could be read just now');
    return { at, alarms: alarms.map((a) => ({ key: a.key, name: a.key.startsWith('seat:') ? 'AI account' : a.name, level: a.level, text: a.plain })) };
  },
  clearCache(): void { cache.clear(); parts.clear(); },
};
