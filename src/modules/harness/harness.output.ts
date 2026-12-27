import { config } from '../../core/config.js';
import { sql } from '../../db/index.js';
import { ttlCache } from '../hq/hq.cache.js';
import { boundedAll } from '../hq/hq.concurrency.js';
import { releaseDay } from '../buscaminas/buscaminas.days.js';
import { DRAWN_GAMES, isDrawnGame } from './harness.days.drawn.js';
import { DAYS_AHEAD } from './harness.days.js';
import { dailyTypes } from './harness.daily-types.js';
import { goalBoards } from './harness.goal-boards.js';
import { checkLists, type ListCheck } from './harness.lists.js';
import { makersService, type MakerView } from './harness.makers.js';
import { seatIsAlarm, seatsDown, seatView, type SeatAgent, type SeatRow, type SeatView } from './harness.output.seats.js';
import { KICKS_PER_DAY } from '../sky-shot/sky-shot.rules.js';
import { DAILY_GAMES, dailyRunway, notPlayable, type RunwayRow } from './harness.runway.js';

// What really came out (HQ → Content → Agents → Makers): for every game on the Play page, when the last new thing went
// into it, how much is still wanted, how long the oldest work waits, and why nothing comes when nothing comes. A job
// that says "ok" proves nothing here: only a stored day, a live question or an added answer counts. The content watch
// asks for `alarms` and says each one once on Telegram.
//
// Nothing is remembered between two looks: since when a game waits follows from what is stored.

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
  /** The maker outside HQ it comes from (harness.makers.list.ts). */
  maker?: string;
  /** Its last words when it brought nothing. */
  says: string;
}

/** ok: something came lately. full: nothing is wanted. stopped: wanted, and nothing comes. person: a person has to put it in. off: switched off. */
export type OutputState = 'ok' | 'full' | 'stopped' | 'person' | 'off';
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
}
export interface Alarm { key: string; name: string; level: 'red' | 'orange'; text: string }

const ge = (at: Date | string): string => new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Asia/Tbilisi' }).format(new Date(at)).replace(',', '');
const many = (n: number, [one, more]: readonly [string, string]): string => `${n.toLocaleString('en-US')} ${n === 1 ? one : more}`;
const latest = (...times: Array<Date | null>): Date | null => times.reduce((a, b) => (b && (!a || b > a) ? b : a), null);

/** Pure: why nothing comes, the first cause that explains it. */
export function whyStopped(e: Evidence, down: ReadonlyMap<string, string>): string {
  const stuck = e.agents.map((a) => down.get(a)).find(Boolean);
  if (stuck) return stuck;
  if (e.turnedDown > 0) return `${many(e.turnedDown, ['was', 'were'])} made and turned down, none passed`;
  if (e.jobsFailed > 0 && e.jobsFailed >= e.jobsDone) return `${many(e.jobsFailed, ['job', 'jobs'])} failed`;
  if (e.says) return e.says;
  if (e.jobsDone > 0) return `${many(e.jobsDone, ['job', 'jobs'])} ended well, but nothing came out`;
  return 'Nothing works on it';
}

/** Pure: what one output is doing. `down`: the agents no AI account can run now, and why. */
export function outputOf(e: Evidence, down: ReadonlyMap<string, string>, now: Date): OutputView {
  const view = { key: e.key, name: e.name, unit: e.unit, lastAt: e.lastAt?.toISOString() ?? null, have: e.have, want: e.want, waiting: e.waiting, waitingSince: e.waitingSince?.toISOString() ?? null };
  const still = (state: OutputState, since: Date | null = null, why = ''): OutputView => ({ ...view, state, since: since?.toISOString() ?? null, why });
  if (!e.on) return still('off');
  const long = (since: Date) => now.getTime() - since.getTime() > e.quietHours * HOUR;
  if (e.forPerson && long(latest(e.forPerson.since, e.lastAt)!)) return still('person', e.forPerson.since, `${many(e.forPerson.n, e.unit)} ${e.forPerson.n === 1 ? 'waits' : 'wait'} for a person`);
  if (!e.wantedSince) return still('full');
  // Wanted for an hour is not "nothing for a week", however long ago the last one came.
  const since = latest(e.lastAt, e.wantedSince)!;
  return long(since) ? still('stopped', since, whyStopped(e, down)) : still('ok');
}

// ── what is read ──

/** Off the Play page: their days may end without a word. */
const NOT_PLAYED: ReadonlySet<string> = new Set(['ultimo']);
/** The names players see; the runway keeps the ones the tables have. */
const NAMES: Readonly<Record<string, string>> = { conexiones: 'Connections', 'dato-falso': 'Odd One Out', 'football-race': 'Horserace', 'grid-daily': 'Daily Tic Tac Toe', minuto: 'What Minute?', pistas: 'Who Am I?', 'shared-player': 'Played for Both', tenable: 'Top 10' };
const DAY_AGENTS: Readonly<Record<string, readonly string[]>> = { pistas: ['day-builder', 'fact-checker', 'localizer', 'locale-checker'], minuto: ['day-builder', 'fact-checker', 'localizer', 'locale-checker'] };
const MAKER_OF: Readonly<Record<string, string>> = { darts501: 'darts-days', 'sky-shot': 'sky-shot-days' };
const DARTS_AHEAD = 30;
/** Questions Sky Shot should have ready beside its stored days: a week. */
const SKY_LIBRARY = 7 * KICKS_PER_DAY;

/** Pure: how many days ahead a game should have, never past the end of its calendar. */
export function wantedDays(game: string, row: Pick<RunwayRow, 'calendarEnds'>, policy: unknown, today: string): number {
  const said = Number(policy);
  const own = game === 'sky-shot' ? Math.max(0, config.SKY_SHOT_DAYS_AHEAD - 1) : game === 'darts501' ? DARTS_AHEAD : isDrawnGame(game) ? DRAWN_GAMES[game].ahead : DAYS_AHEAD;
  const ahead = policy !== undefined && policy !== null && Number.isFinite(said) && said >= 0 ? Math.trunc(said) : own;
  return row.calendarEnds ? Math.min(ahead, Math.max(0, Math.round((Date.parse(row.calendarEnds) - Date.parse(today)) / DAY))) : ahead;
}

/** Pure: the moment the days that are left became too few. A day opens at 07:00 in Georgia, 03:00 UTC. */
export const shortSince = (daysLeft: number, want: number, today: string): Date | null =>
  daysLeft >= want ? null : new Date(Date.parse(`${today}T03:00:00Z`) - (want - daysLeft - 1) * DAY);

interface LineRow { key: string; last: Date | null; day: number; waiting: number; oldest: Date | null; begun: Date | null; down: number }

const KICK_OFF_JOBS = ['plan', 'make', 'quality_judge', 'fact_check', 'localize', 'locale_check', 'content_write'];
const TYPE_JOBS = ['types_judge', 'types_answer', 'types_facts', 'types_write', 'types_read'];
const GOAL_JOBS = ['goal_draw', 'goal_check', 'goal_facts', 'goal_read', 'goal_look'];
const ROUND_JOBS = ['round_plan', 'round_write', 'round_check', 'round_localize', 'round_locale_check'];

/** The lines that have no calendar. `begun`: the first work since the last one came out, so a week without need is not a stop. */
const readLines = () => sql<LineRow[]>`
  WITH kick AS (SELECT max(created_at) AS last, count(*) FILTER (WHERE created_at > now() - interval '24 hours')::int AS day FROM room_pool WHERE game = 'zone_match'),
  open_items AS (SELECT count(*)::int AS n, min(created_at) AS oldest FROM harness.items WHERE mode = 'classic' AND stage IN ('draft', 'validated', 'verified', 'localized', 'approved')),
  open_briefs AS (SELECT count(*)::int AS n, min(created_at) AS oldest FROM harness.briefs WHERE mode = 'classic' AND status = 'open'),
  no_items AS (SELECT count(*)::int AS n, min(i.created_at) AS oldest FROM harness.items i, kick WHERE i.mode = 'classic' AND i.stage = 'rejected' AND i.updated_at > coalesce(kick.last, '-infinity')),
  types AS (SELECT max(published_at) AS last, count(*) FILTER (WHERE published_at > now() - interval '24 hours')::int AS day,
      count(*) FILTER (WHERE state IN ('judge', 'answer', 'facts', 'write', 'read', 'ready'))::int AS waiting, min(created_at) FILTER (WHERE state IN ('judge', 'answer', 'facts', 'write', 'read', 'ready')) AS oldest FROM harness.type_drafts),
  no_types AS (SELECT count(*)::int AS n, min(d.created_at) AS oldest FROM harness.type_drafts d, types WHERE d.state = 'refused' AND d.updated_at > coalesce(types.last, '-infinity')),
  goals AS (SELECT max(decided_at) FILTER (WHERE state = 'live') AS last, count(*) FILTER (WHERE state = 'live' AND decided_at > now() - interval '24 hours')::int AS day,
      count(*) FILTER (WHERE state IN ('draw', 'check', 'facts', 'read', 'look'))::int AS waiting, min(created_at) FILTER (WHERE state IN ('draw', 'check', 'facts', 'read', 'look')) AS oldest FROM harness.goal_boards),
  no_goals AS (SELECT count(*)::int AS n, min(b.created_at) AS oldest FROM harness.goal_boards b, goals WHERE b.state IN ('refused', 'dropped') AND b.updated_at > coalesce(goals.last, '-infinity')),
  person AS (SELECT count(*)::int AS n, min(updated_at) AS oldest FROM harness.goal_boards WHERE state = 'waiting'),
  refused AS (SELECT max(state_at) FILTER (WHERE state = 'added') AS last, count(*) FILTER (WHERE state = 'added' AND state_at > now() - interval '24 hours')::int AS day,
      count(*) FILTER (WHERE state IN ('found', 'ready') AND verdict = 'right')::int AS waiting, min(state_at) FILTER (WHERE state IN ('found', 'ready') AND verdict = 'right') AS oldest FROM harness.refused_answers),
  ttt AS (SELECT max(ran_at) FILTER (WHERE status = 'updated' AND players_added + facts_added > 0) AS last, (SELECT waiting FROM football_grid_answer_nights ORDER BY night DESC LIMIT 1) AS waiting, max(ran_at) AS ran FROM football_grid_answer_nights),
  duels AS (SELECT max(created_at) AS last, count(*) FILTER (WHERE created_at > now() - interval '24 hours')::int AS day FROM duel_pool WHERE game <> 'ultimo'),
  sky AS (SELECT max(created_at) AS last, count(*) FILTER (WHERE created_at > now() - interval '24 hours')::int AS day FROM sky_shot_questions WHERE status = 'ready')
  SELECT 'kick-off' AS key, kick.last, kick.day, open_items.n + open_briefs.n AS waiting, least(open_items.oldest, open_briefs.oldest) AS oldest, least(open_items.oldest, open_briefs.oldest, no_items.oldest) AS begun, no_items.n AS down FROM kick, open_items, open_briefs, no_items
  UNION ALL SELECT 'types', types.last, types.day, types.waiting, types.oldest, least(types.oldest, no_types.oldest), no_types.n FROM types, no_types
  UNION ALL SELECT 'goals', goals.last, goals.day, goals.waiting, goals.oldest, least(goals.oldest, no_goals.oldest), no_goals.n FROM goals, no_goals
  UNION ALL SELECT 'goals-person', NULL, 0, person.n, person.oldest, NULL, 0 FROM person
  UNION ALL SELECT 'refused', refused.last, refused.day, refused.waiting, refused.oldest, refused.oldest, 0 FROM refused
  UNION ALL SELECT 'ttt', ttt.last, 0, coalesce(ttt.waiting, 0), NULL, NULL, 0 FROM ttt
  UNION ALL SELECT 'duels', duels.last, duels.day, 0, NULL, NULL, 0 FROM duels
  UNION ALL SELECT 'sky', sky.last, sky.day, 0, NULL, NULL, 0 FROM sky`;


/** Jobs that ended since the last thing came out, by line. A day's round names its game. */
const readJobs = (since: ReadonlyArray<{ line: string; kinds: readonly string[]; game: string | null; at: Date }>) => sql<Array<{ line: string; done: number; failed: number }>>`
  SELECT s.line, count(j.id) FILTER (WHERE j.status = 'done')::int AS done, count(j.id) FILTER (WHERE j.status = 'failed')::int AS failed
    FROM jsonb_to_recordset(${sql.json(since as never)}::jsonb) AS s(line text, kinds jsonb, game text, at timestamptz)
    LEFT JOIN harness.jobs j ON s.kinds ? j.kind AND j.finished_at > greatest(s.at, now() - interval '14 days') AND (j.input ->> 'line') IS DISTINCT FROM 'bank'
      AND (s.game IS NULL OR s.game = coalesce((SELECT d.game FROM harness.day_rounds d WHERE d.id = j.day_round_id), j.input ->> 'game'))
   GROUP BY 1`;

/** When a day of each game was last added, and what the Day Builder dropped since. */
async function readDays(): Promise<Map<string, { last: Date | null; down: number; open: number; oldest: Date | null }>> {
  const rows = await sql.unsafe<Array<{ key: string; last: Date | null; down: number; open: number; oldest: Date | null }>>(PLAYED.map((g) => `
    SELECT '${g.key}' AS key, d.last, ${g.key in DAY_AGENTS ? `(SELECT count(*)::int FROM harness.day_rounds r WHERE r.game = '${g.key}' AND r.status = 'dropped' AND r.updated_at > coalesce(d.last, '-infinity'))` : '0'} AS down,
      ${g.key in DAY_AGENTS ? `(SELECT count(*)::int FROM harness.day_rounds r WHERE r.game = '${g.key}' AND r.status NOT IN ('used', 'dropped'))` : '0'} AS open,
      ${g.key in DAY_AGENTS ? `(SELECT min(created_at) FROM harness.day_rounds r WHERE r.game = '${g.key}' AND r.status NOT IN ('used', 'dropped'))` : 'NULL::timestamptz'} AS oldest
      FROM (SELECT max(created_at) AS last FROM public.${g.table} WHERE true${notPlayable(g.key)}) d`).join(' UNION ALL '));
  return new Map(rows.map((r) => [r.key, r]));
}
const PLAYED = DAILY_GAMES.filter((g) => !NOT_PLAYED.has(g.key));

/** What Kick Off is short of, as the planner counts it. */
const readShortage = async (): Promise<number> => (await sql<Array<{ n: number }>>`
  SELECT coalesce(sum(greatest(h.shortage, 0)), 0)::int AS n
    FROM harness.contracts c CROSS JOIN LATERAL harness.classic_health((c.body -> 'ranked' ->> 'view_cap_30d')::int) h WHERE c.mode = 'classic' AND c.active`)[0]?.n ?? 0;

const readSeats = () => sql<SeatRow[]>`
  SELECT a.id, a.provider, a.label, a.status, a.reserved_for_people, a.soft_pct, a.state, a.blocked_until, a.windows, a.last_error, w.at AS worked_at,
         (SELECT min(r.started_at) FROM harness.runs r WHERE r.account_id = a.id AND r.status = 'failed' AND r.started_at > coalesce(w.at, now() - interval '30 days')) AS refused_at
    FROM harness.accounts a LEFT JOIN LATERAL (SELECT max(r.started_at) AS at FROM harness.runs r WHERE r.account_id = a.id AND r.status = 'succeeded' AND r.started_at > now() - interval '30 days') w ON true
   WHERE a.status = 'active' AND NOT a.reserved_for_people ORDER BY a.id`;

/** Work nobody waits for in a game: a report or an email may lie. */
const NOT_CONTENT = '^(report|outreach|idea|feedback|game_|ask|wish)';
const readAgents = () => sql<Array<SeatAgent & { last: Date | null }>>`
  SELECT a.slug, a.name, a.status, a.provider, a.alt_provider, a.alt_model, a.primary_account, a.fallback_accounts, coalesce(q.n, 0)::int AS queued, q.oldest, r.last
    FROM harness.agents a
    LEFT JOIN (SELECT agent_slug, count(*) AS n, min(created_at) AS oldest FROM harness.jobs WHERE status = 'queued' AND kind !~ ${NOT_CONTENT} GROUP BY 1) q ON q.agent_slug = a.slug
    LEFT JOIN LATERAL (SELECT max(started_at) AS last FROM harness.runs WHERE agent_slug = a.slug) r ON true
   WHERE a.status <> 'archived'`;

export interface QueueView { agent: string; name: string; waiting: number; since: string; why: string }
export interface OutputBoard { at: string; paused: boolean; outputs: OutputView[]; seats: SeatView[]; queues: QueueView[]; lists: ListCheck; alarms: Alarm[] }

/** A job this old waits for something that does not come by itself. */
const OLD_JOB_MS = DAY;
/** Work is there and no agent has started any for this long. */
const IDLE_MS = 2 * HOUR;
/** Its line in the list above says it already, or it has no players: Squad Spin is off the Play page. */
const MAKER_LEFT_OUT = /^squad-spin|-staging$/;

/** Pure: a maker outside HQ that has not had a good run for two of its rounds, and at least a day and a half. */
export function makerStands(m: Pick<MakerView, 'id' | 'host' | 'isOn' | 'state' | 'every' | 'startedAt' | 'finishedAt' | 'lastOkAt' | 'runs' | 'switchedAt'>, now: Date): Date | null {
  if (m.host === 'hand' || !m.isOn || MAKER_LEFT_OUT.test(m.id) || (m.state !== 'failed' && m.state !== 'late')) return null;
  const good = [m.lastOkAt, m.switchedAt, ...m.runs.filter((r) => r.result !== 'failed').map((r) => r.at)].filter((t): t is string => t !== null).sort().at(-1);
  if (!good) return m.runs.length > 1 ? new Date(m.runs.at(-1)!.at) : null;
  return now.getTime() - Date.parse(good) > Math.max(2 * (m.every ?? 1_440) * 60_000, m.every !== null && m.every < 1_440 ? 0 : 36 * HOUR) ? new Date(good) : null;
}

/** Pure: what a person must hear of. Each has one key for as long as it lasts, so it is said once. */
export function alarmsOf(b: Omit<OutputBoard, 'alarms' | 'at'>, makers: readonly MakerView[], now: Date): Alarm[] {
  if (b.paused) return [{ key: 'paused', name: 'HQ', level: 'orange', text: 'HQ is paused, so no agent makes anything' }];
  const outputs = b.outputs.flatMap((o): Alarm[] => {
    const stock = o.want !== null && o.have !== null ? ` ${o.have} of ${many(o.want, o.unit)} ready.` : '';
    if (o.state === 'stopped') return [{ key: `output:${o.key}`, name: o.name, level: 'red', text: `${o.name}: nothing new since ${ge(o.since!)}.${stock} ${o.why}` }];
    return o.state === 'person' ? [{ key: `person:${o.key}`, name: o.name, level: 'orange', text: `${o.name}: ${o.why} since ${ge(o.since!)}` }] : [];
  });
  const seats = b.seats.filter((s) => seatIsAlarm(s, now)).map((s): Alarm => ({
    key: `seat:${s.id}`, name: s.name, level: s.state === 'refused' || s.waiting > 0 || s.provider === 'codex' ? 'red' : 'orange',
    text: `AI account ${s.name} ${s.state === 'refused' ? 'is refused: somebody must log in again' : 'is empty'}${s.since ? ` since ${ge(s.since)}` : ''}.${s.backAt ? ` Back ${ge(s.backAt)}.` : ''}${s.waiting ? ` ${many(s.waiting, ['job waits', 'jobs wait'])}.` : ''}`,
  }));
  const queues = b.queues.map((q): Alarm => ({ key: `queue:${q.agent}`, name: q.name, level: 'orange', text: `${q.name}: ${many(q.waiting, ['job waits', 'jobs wait'])}, the oldest since ${ge(q.since)}. ${q.why}` }));
  const lists = b.lists.games.filter((l) => l.wrong).map((l): Alarm => ({ key: `list:${l.key}:${l.kind}`, name: l.name, level: 'red', text: `${l.name}: new days are still made with an old list of names. The newest is ${l.newest}, and ${many(l.days, ['coming day is', 'coming days are'])} not on it` }));
  const open = b.lists.unfinished;
  // Loaded in steps: a day is plenty to finish it.
  if (open && now.getTime() - Date.parse(open.at) > DAY) lists.push({ key: 'list:unfinished', name: 'List of footballers', level: 'orange', text: `The list of footballers ${open.id} lacks its Russian, Greek or Arabic names since ${ge(open.at)}, so no game takes it` });
  const said = new Set(b.outputs.filter((o) => o.state === 'stopped').map((o) => MAKER_OF[o.key]));
  const stands = makers.flatMap((m): Alarm[] => {
    const since = said.has(m.id) ? null : makerStands(m, now);
    return since ? [{ key: `maker:${m.id}`, name: m.name, level: m.live ? 'red' : 'orange', text: `${m.name}: no good run since ${ge(since)}. ${m.says || 'It says nothing'}`.trim() }] : [];
  });
  return [...outputs, ...lists, ...seats, ...queues, ...stands].sort((a, z) => Number(z.level === 'red') - Number(a.level === 'red'));
}

/** Kick Off's shortage takes the database seconds to count, and the lists read every room: not more often. */
const supply = ttlCache<'supply', { types: number; goals: number; kickOff: number; lists: ListCheck }>(2 * HOUR);
const readSupply = async (today: string) => {
  const types = [...(await dailyTypes.byKind()).values()].reduce((n, k) => n + k.waiting, 0);
  return { types, goals: await goalBoards.undrawnCount(), kickOff: await readShortage(), lists: await checkLists(today) };
};

async function look(now: Date): Promise<OutputBoard> {
  const today = releaseDay(now);
  const [runway, days, lines, policies, stock, seatRows, agents, makers, settings] = await boundedAll([
    () => dailyRunway(now),
    readDays,
    readLines,
    () => sql<Array<{ key: string; value: unknown }>>`SELECT key, value FROM harness.policies WHERE key ~ '^(days|classic\\.kick_off|types|goals|duels|refusals|content_write)\\.'`,
    () => supply.get('supply', () => readSupply(today)),
    readSeats,
    readAgents,
    () => makersService.list(now),
    () => sql<Array<{ paused: boolean }>>`SELECT paused FROM harness.settings WHERE id`,
  ], 1);
  const policy = new Map(policies.map((p) => [p.key, p.value]));
  const on = (key: string) => policy.get(key) === true;
  const line = new Map(lines.map((l) => [l.key, l]));
  const maker = new Map(makers.makers.map((m) => [m.id, m]));
  const words = (id: string | undefined) => { const m = id ? maker.get(id) : undefined; return m && m.state !== 'ok' && m.says ? m.says : ''; };
  const base = { have: null, want: null, waiting: 0, waitingSince: null, turnedDown: 0, jobsDone: 0, jobsFailed: 0, agents: [], says: '', on: true } satisfies Partial<Evidence>;

  const daily = PLAYED.map((g): Evidence => {
    const row = runway.find((r) => r.key === g.key)!;
    const d = days.get(g.key);
    const want = wantedDays(g.key, row, policy.get(`days.${g.key}.ahead`), today);
    return {
      ...base, key: g.key, name: NAMES[g.key] ?? g.label, unit: ['day', 'days'], quietHours: 36, lastAt: d?.last ?? null, have: row.daysLeft, want, wantedSince: shortSince(row.daysLeft, want, today),
      waiting: d?.open ?? 0, waitingSince: d?.oldest ?? null, turnedDown: d?.down ?? 0, agents: DAY_AGENTS[g.key] ?? [], maker: MAKER_OF[g.key], says: words(MAKER_OF[g.key]),
      on: policy.get(`days.${g.key}.store`) !== false,
    };
  });
  const of = (key: string, l: LineRow | undefined, wanted: boolean, more: Omit<Evidence, keyof typeof base | 'key' | 'lastAt' | 'wantedSince'> & Partial<Evidence>): Evidence => ({
    ...base, key, lastAt: l?.last ?? null, waiting: l?.waiting ?? 0, waitingSince: l?.oldest ?? null, turnedDown: l?.down ?? 0,
    // Since when is not always written down: then the last one that came out is the start, and with none at all it waits long enough.
    wantedSince: wanted ? (l?.begun ?? l?.last ?? new Date(now.getTime() - 14 * DAY)) : null, ...more,
  });
  const [kick, types, goals, person, refused, ttt, duels, sky] = ['kick-off', 'types', 'goals', 'goals-person', 'refused', 'ttt', 'duels', 'sky'].map((k) => line.get(k));
  const library = runway.find((r) => r.key === 'sky-shot')?.library;
  const pools: Evidence[] = [
    of('kick-off', kick, stock.kickOff > 0 || (kick?.waiting ?? 0) > 0, { name: 'Kick Off', unit: ['question', 'questions'], quietHours: 36, on: on('classic.kick_off.on') || on('content_write.zone_match.on'), agents: ['content-planner', 'question-maker', 'quality-judge', 'fact-checker', 'localizer', 'locale-checker'] }),
    of('daily-challenges', types, stock.types > 0 || (types?.waiting ?? 0) > 0, { name: 'Daily Challenges', unit: ['question', 'questions'], quietHours: 48, on: on('types.on'), agents: ['quality-reader', 'answer-checker-claude', 'fact-checker', 'localizer', 'locale-checker'] }),
    of('guess-the-goal', goals, stock.goals > 0 || (goals?.waiting ?? 0) > 0, { name: 'Guess the Goal', unit: ['goal', 'goals'], quietHours: 72, on: on('goals.on'), agents: ['goal-analyst', 'goal-checker', 'fact-checker'], forPerson: person?.waiting && person.oldest ? { n: person.waiting, since: person.oldest } : null }),
    of('sky-shot-questions', sky, (library?.unused ?? 0) < SKY_LIBRARY, { name: 'Sky Shot questions', unit: ['question', 'questions'], quietHours: 48, have: library?.unused ?? 0, want: SKY_LIBRARY, maker: 'sky-shot-live', says: words('sky-shot-live') }),
    of('football-grid', ttt, (ttt?.waiting ?? 0) > 0, { name: 'Tic Tac Toe answers', unit: ['answer', 'answers'], quietHours: 96, waiting: 0, maker: 'ttt-morning-live', says: words('ttt-morning-live') }),
    of('refused-answers', refused, (refused?.waiting ?? 0) > 0, { name: 'Answers players typed', unit: ['answer', 'answers'], quietHours: 48, on: on('refusals.on'), agents: ['refusal-reader-codex', 'refusal-reader-claude'], maker: 'refused-answers', says: words('refused-answers') }),
    of('duels', duels, true, { name: 'Friend duels', unit: ['round', 'rounds'], quietHours: 72, on: on('duels.past_days') }),
  ];

  const found = [...daily, ...pools];
  const kinds: Record<string, readonly string[]> = { 'kick-off': KICK_OFF_JOBS, 'daily-challenges': TYPE_JOBS, 'guess-the-goal': GOAL_JOBS, pistas: ROUND_JOBS, minuto: ROUND_JOBS };
  const ask = found.filter((e) => kinds[e.key]).map((e) => ({ line: e.key, kinds: kinds[e.key]!, game: e.key in DAY_AGENTS ? e.key : null, at: e.lastAt ?? new Date(now.getTime() - 14 * DAY) }));
  const jobs = new Map((await readJobs(ask)).map((j) => [j.line, j]));

  const without = seatsDown(agents, seatRows, now);
  const waits = new Map<string, number>();
  for (const a of agents) for (const s of without.get(a.slug) ?? []) waits.set(s.id, (waits.get(s.id) ?? 0) + a.queued);
  const seats = seatRows.map((s) => seatView(s, waits.get(s.id) ?? 0, now));
  const down = new Map([...without].map(([slug, mine]) => [slug, seatWords(mine.map((s) => seats.find((v) => v.id === s.id)!))]));

  const outputs = found.map((e) => outputOf({ ...e, jobsDone: jobs.get(e.key)?.done ?? 0, jobsFailed: jobs.get(e.key)?.failed ?? 0 }, down, now));
  const working = agents.filter((a) => a.status === 'active');
  const lastRun = latest(...working.map((a) => a.last));
  const due = working.filter((a) => a.queued > 0 && a.oldest);
  const idle = due.some((a) => now.getTime() - a.oldest!.getTime() > IDLE_MS) && (!lastRun || now.getTime() - lastRun.getTime() > IDLE_MS);
  const queues = idle
    ? [{ agent: 'all', name: 'All agents', waiting: due.reduce((n, a) => n + a.queued, 0), since: new Date(Math.min(...due.map((a) => a.oldest!.getTime()))).toISOString(), why: 'No agent has started a job for two hours' }]
    : due.filter((a) => now.getTime() - a.oldest!.getTime() > OLD_JOB_MS).map((a) => ({ agent: a.slug, name: a.name, waiting: a.queued, since: a.oldest!.toISOString(), why: down.get(a.slug) ?? '' }));
  const board = { paused: settings[0]?.paused ?? false, outputs, seats, queues, lists: stock.lists };
  return { at: now.toISOString(), ...board, alarms: alarmsOf(board, makers.makers, now) };
}

/** Pure: why an agent cannot run, by the names of its accounts. */
export function seatWords(seats: readonly SeatView[]): string {
  if (!seats.length) return 'It has no AI account';
  const back = seats.map((s) => s.backAt).filter((t): t is string => t !== null).sort()[0];
  const names = seats.map((s) => s.name).join(', ');
  return `AI account ${names} ${seats.every((s) => s.state === 'refused') ? (seats.length > 1 ? 'are refused' : 'is refused') : seats.length > 1 ? 'are empty' : 'is empty'}${back ? ` until ${ge(back)}` : ''}`;
}

/** Its waits are counted in hours, and counting Sky Shot's unused questions alone takes seconds. */
const cache = ttlCache<'board', OutputBoard>(10 * 60_000);
export const output = {
  board: (now: Date = new Date()): Promise<OutputBoard> => cache.get('board', () => look(now)),
  /** What the content watch says on Telegram. */
  alarms: async (): Promise<Pick<OutputBoard, 'at' | 'alarms'>> => { const { at, alarms } = await output.board(); return { at, alarms }; },
  clearCache(): void { cache.clear(); supply.clear(); },
};
