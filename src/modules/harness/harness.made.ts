import { z } from 'zod';
import { NotFoundError } from '../../core/errors.js';
import { sql } from '../../db/index.js';
import { ROOM_LOCALES } from '../room/room.types.js';
import { ttlCache } from '../hq/hq.cache.js';
import { boundedAll } from '../hq/hq.concurrency.js';
import { gameKey, questionItem } from './harness.agent-outputs.js';
import { whyNotInKickOff, type KickOffWhy } from './harness.content-care.js';
import { draftItem, endedBy, placeOf, STEP_AGENT, STEPS as TYPE_STEPS, type DraftRow, type Step } from './harness.daily-types.rules.js';
import { agentsNow } from './harness.flow.js';
import { GOAL_AGENT, GOAL_STEPS, goalItem, goalPlace, goalWord, type GoalLine, type GoalStep } from './harness.goal-boards.rules.js';
import { issueText, kickoffItem, roundItem, SHELF_PAGE, SHELVES, whyFailed, type ShelfItem, type ShelfKey } from './harness.game-shelves.js';
import { GAMES, shownAs } from './harness.games.js';
import { notImportedDraftSql, notImportedItemSql } from './harness.import-origin.js';
import { contentMarks } from './harness.marks.js';
import { placeSql, type Place } from './harness.places.js';

// HQ → Content → Now and Questions: every question and puzzle HQ's agents wrote on a day (Georgia), how far each one is,
// who worked on it and what they said. What a program draws without an agent is counted on the game's own page.

export type MadeState = 'moving' | 'live' | 'out' | 'person';
/** `now`: an agent is on it; `waits`: its turn, nobody is on it; `next`: later; `none`: this kind has no such step. */
export type StepState = 'done' | 'now' | 'waits' | 'out' | 'next' | 'none';
export const STEPS = ['write', 'quality', 'facts', 'languages', 'game'] as const;
export type StepKey = (typeof STEPS)[number];
export interface MadeStep { key: StepKey; state: StepState; /** The agent, by its name. */ who: string; /** The AI it ran on. */ model: string; at: string | null; says: string }
export interface MadeItem { id: string; game: string; gameName: string; /** A question of the bank that Kick Off asks too. */ inKickOff: boolean; /** Where a question of the bank is, once it is through. */ place?: Place; state: MadeState; at: string; shelf: ShelfKey | null; item: ShelfItem; steps: MadeStep[] }
export interface MadeView {
  at: string;
  day: string;
  counts: Record<'all' | MadeState, number>;
  /** What is at each step this minute, whatever day it was written. */
  line: Record<StepKey, number>;
  /**
   * The day's questions that went out, by the checker that threw them out. `person`: a team member. `rule`: our own
   * program, a repeat or broken. `nobody`: a step never brought an answer. `clip`: the video does not show the goal.
   */
  out: Array<{ by: 'facts' | 'quality' | 'languages' | 'person' | 'rule' | 'nobody' | 'clip'; n: number }>;
  /** The last two weeks, newest first. */
  days: Array<{ day: string; n: number; live: number; out: number }>;
  games: Array<{ key: string; name: string; n: number; live: number }>;
  total: number;
  page: number;
  items: MadeItem[];
}

export const madeQuerySchema = z.object({
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((d) => !Number.isNaN(Date.parse(d)), 'No such day').optional(),
  state: z.enum(['moving', 'live', 'out', 'person']).optional(),
  game: z.string().regex(/^[a-z0-9-]{2,40}$/).optional(),
  page: z.coerce.number().int().min(0).max(100).default(0),
});
export type MadeQuery = z.infer<typeof madeQuerySchema>;

type Source = 'bank' | 'round' | 'kickoff' | 'sky' | 'types' | 'goals';
interface Listed { source: Source; id: string; game: string; state: MadeState; at: Date }
interface JobRow { id: string; kind: string; status: string; agent: string; item_id: string | null; brief_id: string | null; day_round_id: string | null; at: Date | null }
interface VerdictRow { item_id: string; job_id: string | null; kind: 'fact' | 'quality' | 'locale'; decision: 'pass' | 'revise' | 'reject'; score: string | number | null; issues: unknown; at: Date }

const DAY_MS = 86_400_000;
/** Pure: today in Georgia. */
export const dayInGeorgia = (now: Date) => new Date(now.getTime() + 4 * 3_600_000).toISOString().slice(0, 10);
const bounds = (day: string) => { const from = new Date(`${day}T00:00:00+04:00`); return { from, to: new Date(from.getTime() + DAY_MS) }; };

/** Where a question of the bank is, by its stage: what is done, and whose turn it is. `checking`: the judge passed it, its facts are being looked up. */
const BANK_TURN: Readonly<Record<string, StepKey[]>> = { draft: ['write'], validated: ['quality', 'facts'], checking: ['facts'], verified: ['languages'], localized: ['languages'], approved: ['game'] };
const ROUND_TURN: Readonly<Record<string, StepKey[]>> = { planned: ['write'], written: ['facts'], checked: ['languages'], localized: ['languages'], ready: ['game'] };
/** The Daily questions maker reads a waiting draft first and looks up its facts after that. */
const TYPES_TURN: Readonly<Record<string, StepKey[]>> = { judge: ['quality'], answer: ['facts'], facts: ['facts'], write: ['languages'], read: ['languages'], ready: ['game'] };
const STEP_OF: Readonly<Record<string, StepKey>> = {
  make: 'write', fact_check: 'facts', quality_judge: 'quality', localize: 'languages', locale_check: 'languages',
  round_write: 'write', round_check: 'facts', round_localize: 'languages', round_locale_check: 'languages',
};
const VERDICT_STEP = { fact: 'facts', quality: 'quality', locale: 'languages' } as const;

export interface Track {
  /** Whose turn it is by its stage; empty when it is through or out. */
  turn: readonly StepKey[];
  state: MadeState;
  /** Steps this kind does not have. */
  without?: readonly StepKey[];
  jobs: readonly JobRow[];
  verdicts?: readonly VerdictRow[];
  madeAt: Date;
  /** Why it went out, when no checker's word says it. */
  note?: string;
  /** When it went into the game. */
  liveAt?: Date | null;
}
/** Pure: the five steps of one question, from the jobs and verdicts it left behind. */
export function stepsOf(t: Track, nameOf: (slug: string) => string, modelOf: (job: string) => string): MadeStep[] {
  const reached = t.turn.length ? STEPS.indexOf(t.turn[0]!) : t.state === 'live' ? STEPS.length : -1;
  const passed = (kind: VerdictRow['kind']) => [...(t.verdicts ?? [])].filter((v) => v.kind === kind).sort((x, y) => x.at.getTime() - y.at.getTime()).at(-1)?.decision === 'pass';
  const steps = STEPS.map((key, i): MadeStep => {
    if (t.without?.includes(key)) return { key, state: 'none', who: '', model: '', at: null, says: '' };
    const jobs = t.jobs.filter((j) => STEP_OF[j.kind] === key);
    const open = jobs.filter((j) => j.status === 'running' || j.status === 'queued');
    const last = jobs.filter((j) => j.status === 'done').sort((a, b) => (b.at?.getTime() ?? 0) - (a.at?.getTime() ?? 0))[0];
    const said = (t.verdicts ?? []).filter((v) => VERDICT_STEP[v.kind] === key).sort((a, b) => a.at.getTime() - b.at.getTime());
    const word = said.at(-1);
    const on = open.find((j) => j.status === 'running');
    const by = on ?? last;
    const base = { key, who: by ? nameOf(by.agent) : '', model: by && !on ? modelOf(by.id) : '', at: (on ? null : word?.at ?? last?.at ?? (key === 'write' ? t.madeAt : null))?.toISOString() ?? null };
    const back = said.filter((v) => v.decision === 'revise').length;
    const score = word?.kind === 'quality' && word.score != null ? `${Number(word.score)} of 10.` : '';
    const fixed = back && word?.decision === 'pass' ? `Sent back ${back === 1 ? 'once' : `${back} times`} and fixed.` : '';
    const says = [score, word && word.decision !== 'pass' ? issueText(word.issues) : fixed].filter(Boolean).join(' ');
    if (key === 'game') return { ...base, at: t.liveAt?.toISOString() ?? null, state: t.state === 'live' ? 'done' : t.turn.includes('game') ? 'waits' : 'next', says: '' };
    if (on) return { ...base, state: 'now', says };
    if (t.state === 'out') {
      const threw = word?.decision === 'reject' || (word?.decision === 'revise' && said.length > 0);
      return { ...base, state: threw ? 'out' : word || last || key === 'write' ? 'done' : 'next', says };
    }
    // Stopped until a person says what now: at a checker's word against it, or where a check never came back.
    if (t.state === 'person' && key !== 'write') {
      const judged = passed('quality') || t.without?.includes('quality');
      const checked = key === 'quality' || (judged && (key === 'facts' || passed('fact')));
      return word ? { ...base, state: word.decision === 'pass' ? 'done' : 'out', says } : { ...base, state: checked ? 'waits' : 'next', says: checked ? whyFailed(t.note ?? '') : '' };
    }
    // The facts of a question are looked up only when the quality judge passed it.
    if (key === 'facts' && t.turn.includes('quality') && !passed('quality') && !open.length && !word) return { ...base, state: 'next', says };
    if (t.turn.includes(key) && (open.length > 0 || !word || word.decision !== 'pass')) return { ...base, state: 'waits', says };
    return { ...base, state: reached === -1 || i < reached || word?.decision === 'pass' ? 'done' : 'next', says };
  });
  // Thrown out by a rule of ours, or by an agent that leaves no verdict: said where it stopped.
  if (t.state === 'out' && !steps.some((s) => s.state === 'out')) {
    const stopped = [...steps].reverse().find((s) => s.state === 'done') ?? steps[0]!;
    stopped.state = 'out';
    stopped.says = t.note || stopped.says;
  }
  return steps;
}

/** What our own program stopped before any agent saw it is listed on the game's page, not here. (Of `harness.type_drafts`.) */
const looked = () => sql`NOT said ? 'code' AND ${notImportedDraftSql(sql)}`;
/** The day's work of every kind in one list. `at`: when something last happened to it. */
const listOf = (from: Date, to: Date) => sql`
  SELECT 'bank' AS source, id::text AS id, 'ranked' AS game, updated_at AS at,
         CASE WHEN stage IN ('live', 'resting') THEN 'live' WHEN stage IN ('rejected', 'retired') THEN 'out' WHEN stage = 'escalated' THEN 'person' ELSE 'moving' END AS state
    FROM harness.items WHERE ${notImportedItemSql(sql)} AND created_at >= ${from} AND created_at < ${to}
  UNION ALL SELECT 'round', id::text, game, updated_at, CASE status WHEN 'used' THEN 'live' WHEN 'dropped' THEN 'out' ELSE 'moving' END FROM harness.day_rounds WHERE created_at >= ${from} AND created_at < ${to}
  UNION ALL SELECT 'kickoff', item_id, 'zone-match', coalesce(decided_at, created_at), CASE status WHEN 'added' THEN 'live' WHEN 'turned_down' THEN 'out' ELSE 'moving' END
    FROM harness.content_write_items WHERE game = 'zone_match' AND created_at >= ${from} AND created_at < ${to}
  UNION ALL SELECT 'sky', id::text, 'sky-shot', created_at, CASE status WHEN 'ready' THEN 'live' WHEN 'dropped' THEN 'out' ELSE 'person' END FROM sky_shot_questions WHERE source = 'agent' AND created_at >= ${from} AND created_at < ${to}
  UNION ALL SELECT 'types', id::text, 'daily-challenges', updated_at, CASE WHEN state = 'published' THEN 'live' WHEN state IN ('refused', 'dropped', 'undone') THEN 'out' ELSE 'moving' END
    FROM harness.type_drafts WHERE ${looked()} AND created_at >= ${from} AND created_at < ${to}
  UNION ALL SELECT 'goals', id::text, 'guess-the-goal', updated_at, CASE WHEN state = 'live' THEN 'live' WHEN state = 'waiting' THEN 'person' WHEN state IN ('draw', 'check', 'facts', 'read', 'look') THEN 'moving' ELSE 'out' END
    FROM harness.goal_boards WHERE created_at >= ${from} AND created_at < ${to}`;

async function bankItems(ids: string[], jobs: readonly JobRow[], names: Names): Promise<Map<string, Pick<MadeItem, 'shelf' | 'item' | 'steps'>>> {
  if (!ids.length) return new Map();
  const [rows, verdicts] = await boundedAll([
    () => sql<Array<Parameters<typeof questionItem>[0] & { last_issues: unknown; released_at: Date | null }>>`
      SELECT i.id, i.brief_id, i.stage, i.difficulty, i.payload, i.question_id, i.created_at, i.revise_count, i.last_issues, i.released_at, c.name ->> 'en' AS category
        FROM harness.items i LEFT JOIN categories c ON c.id = i.category_id WHERE i.id = ANY(${ids}::uuid[])`,
    () => sql<VerdictRow[]>`SELECT item_id, job_id, kind, decision, score, issues, created_at AS at FROM harness.verdicts WHERE item_id = ANY(${ids}::uuid[])`,
  ], 2);
  return new Map(rows.map((r) => {
    const state: MadeState = r.stage === 'live' || r.stage === 'resting' ? 'live' : r.stage === 'rejected' || r.stage === 'retired' ? 'out' : r.stage === 'escalated' ? 'person' : 'moving';
    const mine = jobs.filter((j) => j.item_id === r.id || (j.kind === 'make' && j.brief_id !== null && j.brief_id === r.brief_id && j.item_id === null));
    return [r.id, { ...questionItem(r), steps: stepsOf({ turn: BANK_TURN[r.stage] ?? [], state, jobs: mine, verdicts: verdicts.filter((v) => v.item_id === r.id), madeAt: r.created_at, note: issueText(r.last_issues), liveAt: r.released_at }, names.agent, names.model) }];
  }));
}

async function roundItems(ids: string[], jobs: readonly JobRow[], names: Names): Promise<Map<string, Pick<MadeItem, 'shelf' | 'item' | 'steps'>>> {
  if (!ids.length) return new Map();
  const rows = await sql<Array<Parameters<typeof roundItem>[0] & { game: string; updated_at: Date }>>`
    SELECT id, game, status, difficulty, subject, hint, note, draft, checked, used_on::text AS used_on, created_at, updated_at FROM harness.day_rounds WHERE id = ANY(${ids}::uuid[])`;
  return new Map(rows.map((r) => [r.id, {
    shelf: r.game === 'minuto' ? null : 'rounds' as const, item: roundItem(r),
    steps: stepsOf({
      turn: ROUND_TURN[r.status] ?? [], state: r.status === 'used' ? 'live' : r.status === 'dropped' ? 'out' : 'moving', without: ['quality'],
      jobs: jobs.filter((j) => j.day_round_id === r.id), madeAt: r.created_at, note: whyFailed(r.note), liveAt: r.status === 'used' ? r.updated_at : null,
    }, names.agent, names.model),
  }]));
}

async function kickoffItems(ids: string[]): Promise<Map<string, Pick<MadeItem, 'shelf' | 'item' | 'steps'>>> {
  if (!ids.length) return new Map();
  const rows = await sql<Array<{ item_id: string; status: string; note: string | null; difficulty: string; payload: unknown; writer: string; created_at: Date; decided_at: Date | null }>>`
    SELECT item_id, status, note, difficulty, payload, writer, created_at, decided_at FROM harness.content_write_items WHERE game = 'zone_match' AND item_id = ANY(${ids}::text[])`;
  return new Map(rows.map((r) => {
    const live = r.status === 'added';
    const out = r.status === 'turned_down';
    const step = (key: StepKey, state: StepState, who = '', at: Date | null = null, says = ''): MadeStep => ({ key, state, who, model: key === 'write' ? r.writer : '', at: at?.toISOString() ?? null, says });
    return [r.item_id, {
      shelf: live ? 'kickoff' as const : null, item: kickoffItem({ ...r, enabled: live }),
      steps: [
        step('write', 'done', 'Kick Off Writer', r.created_at), step('quality', 'none'), step('facts', out ? 'out' : live ? 'done' : r.status === 'asked' ? 'now' : 'waits', 'Both Answer Checkers', r.decided_at, out ? r.note ?? '' : ''),
        step('languages', 'done', 'Kick Off Writer', r.created_at), step('game', live ? 'done' : 'next', '', live ? r.decided_at : null),
      ],
    }];
  }));
}

async function skyItems(ids: string[]): Promise<Map<string, Pick<MadeItem, 'shelf' | 'item' | 'steps'>>> {
  if (!ids.length) return new Map();
  const { items } = await SHELVES.sky.items('sky-shot', { page: 0, ids });
  return new Map(items.map((item) => {
    const step = (key: StepKey, state: StepState, who = ''): MadeStep => ({ key, state, who, model: '', at: state === 'done' ? item.madeAt : null, says: '' });
    return [item.id, { shelf: 'sky' as const, item, steps: [step('write', 'done', 'Sky Shot builder'), step('quality', 'none'), step('facts', 'done', 'Sky Shot builder'), step('languages', item.missing.length ? 'waits' : 'done', 'Sky Shot builder'), step('game', item.live ? 'done' : 'waits')] }];
  }));
}

export interface TypesRow extends DraftRow { running: boolean; written_at: Date | null; updated_at: Date; published_at: Date | null }
const TYPE_PARTS = { quality: ['judge'], facts: ['answer', 'facts'], languages: ['write', 'read'] } as const satisfies Partial<Record<StepKey, readonly Step[]>>;
/** Pure: the five steps of a draft the Daily questions maker took: the two checks of its facts are one step here, and so are its translator and its reader. */
export function typesSteps(r: TypesRow, nameOf: (slug: string) => string): MadeStep[] {
  const place = placeOf(r);
  const out = r.state === 'refused' || r.state === 'dropped' || r.state === 'undone';
  const spoke = (r.said ?? {}) as Record<string, Record<string, unknown> | undefined>;
  const changes = (Array.isArray(spoke.changes) ? spoke.changes : []).filter((c): c is string => typeof c === 'string');
  const step = (key: keyof typeof TYPE_PARTS): MadeStep => {
    const parts: readonly Step[] = TYPE_PARTS[key];
    const places = parts.map((p) => TYPE_STEPS.indexOf(p));
    const here = places.includes(place);
    const by = here && out && endedBy(r) === 'person' ? undefined : here ? TYPE_STEPS[place]! : [...parts].reverse().find((p) => spoke[p]);
    const base = { key, who: by ? nameOf(STEP_AGENT[by]) : '', model: by && !(here && !out) ? String(spoke[by]?.model ?? '') : '', at: null, says: '' };
    if (here) return out ? { ...base, state: 'out', at: r.updated_at.toISOString(), says: r.reason } : { ...base, state: r.running ? 'now' : 'waits' };
    if (place < places[0]!) return { ...base, state: 'next' };
    return { ...base, state: 'done', says: key === 'quality' ? String(spoke.judge?.why ?? '') : key === 'facts' && changes.length ? `Put right: ${changes.join('; ')}` : '' };
  };
  const through = place === TYPE_STEPS.length;
  return [
    { key: 'write', state: 'done', who: 'A draft that waited', model: '', at: r.written_at?.toISOString() ?? null, says: '' }, step('quality'), step('facts'), step('languages'),
    { key: 'game', state: r.state === 'published' ? 'done' : !through ? 'next' : out ? 'out' : 'waits', who: '', model: '', at: (through && out ? r.updated_at : r.published_at)?.toISOString() ?? null, says: through && out ? (r.undone_by ? `Taken out: ${r.undone_by}` : r.reason) : '' },
  ];
}

async function typesItems(ids: string[], names: Names): Promise<Map<string, Pick<MadeItem, 'shelf' | 'item' | 'steps'>>> {
  if (!ids.length) return new Map();
  const rows = await sql<TypesRow[]>`
    SELECT d.id, d.question_id, d.kind, d.state, d.before, d.after, d.said, d.reason, d.undone_by, d.updated_at, d.published_at, q.created_at AS written_at,
           EXISTS (SELECT 1 FROM harness.jobs j WHERE j.id = d.job_id AND j.status = 'running' AND j.lease_until > now()) AS running
      FROM harness.type_drafts d JOIN questions q ON q.id = d.question_id WHERE d.id = ANY(${ids}::uuid[])`;
  return new Map(rows.map((r) => [r.id, { ...draftItem(r), steps: typesSteps(r, names.agent) }]));
}

/** Pure: the steps of a goal: drawn from its clip, compared with it, its facts; it comes in all languages already. */
export function goalSteps(r: GoalLine & { running: boolean }, nameOf: (slug: string) => string): MadeStep[] {
  const place = goalPlace(r);
  const spoke = (r.said ?? {}) as Record<string, Record<string, unknown> | undefined>;
  const at = r.updated_at.toISOString();
  const step = (key: StepKey, of: GoalStep): MadeStep => {
    const word = goalWord(of, r);
    const here = GOAL_STEPS[place] === of;
    const out = word === 'out' || word === 'clip' || word === 'none';
    const base = { key, who: here || spoke[of] ? nameOf(GOAL_AGENT[of]) : '', model: here && !out ? '' : String(spoke[of]?.model ?? ''), at: null, says: '' };
    return here ? (out ? { ...base, state: 'out', at, says: r.reason } : { ...base, state: r.running ? 'now' : 'waits' }) : { ...base, state: GOAL_STEPS.indexOf(of) < place ? 'done' : 'next', says: String(spoke[of]?.why ?? '') };
  };
  const [through, live, waits] = [place === GOAL_STEPS.length, r.state === 'live', r.state === 'waiting'];
  const reached = GOAL_STEPS[place];
  return [
    step('write', 'draw'), step('quality', reached === 'read' || reached === 'look' ? reached : 'check'), step('facts', 'facts'), { key: 'languages', state: 'none', who: '', model: '', at: null, says: '' },
    { key: 'game', state: live ? 'done' : waits ? 'waits' : through ? 'out' : 'next', who: '', model: '', at: through && !waits ? at : null, says: waits ? 'Waits for a person to look at it next to the clip' : through && !live ? r.reason || `Taken out: ${r.decided_by ?? ''}` : '' },
  ];
}

async function goalItems(ids: string[], names: Names): Promise<Map<string, Pick<MadeItem, 'shelf' | 'item' | 'steps'>>> {
  if (!ids.length) return new Map();
  const rows = await sql<Array<GoalLine & { running: boolean }>>`
    SELECT b.id, b.goal_id, b.state, b.said, b.reason, b.rounds, b.decided_by, b.updated_at, b.job_id, g.scorer, g.match_label, g.year, g.difficulty, g.status AS goal_status, g.title, g.options,
           EXISTS (SELECT 1 FROM harness.jobs j WHERE j.id = b.job_id AND j.status = 'running' AND j.lease_until > now()) AS running
      FROM harness.goal_boards b JOIN goal_choreographies g ON g.id = b.goal_id WHERE b.id = ANY(${ids}::uuid[])`;
  return new Map(rows.map((r) => [r.id, { shelf: 'goals' as const, item: goalItem(r), steps: goalSteps(r, names.agent) }]));
}

const GOALS_TURN: Readonly<Record<string, StepKey[]>> = { draw: ['write'], check: ['quality'], facts: ['facts'], read: ['quality'], look: ['quality'], waiting: ['game'] };
const TURNS: Readonly<Record<string, Readonly<Record<string, StepKey[]>>>> = { bank: BANK_TURN, round: ROUND_TURN, types: TYPES_TURN, goals: GOALS_TURN };
const turnOf = (turns: Readonly<Record<string, StepKey[]>>, stage: string): StepKey => turns[stage]?.[0] ?? 'write';
/** Pure: how many are at each step. */
export function lineOf(rows: ReadonlyArray<{ source: string; stage: string; n: number }>): Record<StepKey, number> {
  const line = Object.fromEntries(STEPS.map((k) => [k, 0])) as Record<StepKey, number>;
  for (const r of rows) line[turnOf(TURNS[r.source] ?? {}, r.stage)] += r.n;
  return line;
}
const WEEKS_DAYS = 14;
/** What does not change with the filters of the list: asked once for all of them. */
const frameCache = ttlCache<string, Pick<MadeView, 'line' | 'out' | 'days'>>(20_000);
const frameOf = (day: string) => frameCache.get(day, async () => {
  const { from, to } = bounds(day);
  const since = new Date(bounds(dayInGeorgia(new Date())).from.getTime() - (WEEKS_DAYS - 1) * DAY_MS);
  const [line, out, days] = await boundedAll([
    () => sql<Array<{ source: string; stage: string; n: number }>>`
      SELECT 'bank' AS source, CASE WHEN i.stage = 'validated' AND EXISTS (SELECT 1 FROM harness.jobs j WHERE j.item_id = i.id AND j.kind = 'fact_check' AND j.status IN ('queued', 'running')) THEN 'checking' ELSE i.stage END AS stage, count(*)::int AS n
        FROM harness.items i WHERE ${notImportedItemSql(sql, 'i')} AND i.stage IN ('draft', 'validated', 'verified', 'localized', 'approved') GROUP BY 2
      UNION ALL SELECT 'round', status, count(*)::int FROM harness.day_rounds WHERE status IN ('planned', 'written', 'checked', 'localized') GROUP BY 2
      UNION ALL SELECT 'types', state, count(*)::int FROM harness.type_drafts WHERE ${notImportedDraftSql(sql)} AND state IN ('judge', 'answer', 'facts', 'write', 'read', 'ready') GROUP BY 2
      UNION ALL SELECT 'goals', state, count(*)::int FROM harness.goal_boards WHERE state IN ('draw', 'check', 'facts', 'read', 'look', 'waiting') GROUP BY 2`,
    // A question can be turned down by two at once: the first one counts.
    () => sql<Array<{ by: string | null; n: number }>>`
      SELECT CASE WHEN EXISTS (SELECT 1 FROM harness.events e WHERE e.item_id = i.id AND e.type = 'editor' AND e.data ->> 'action' IN ('reject', 'flag')) THEN 'person' ELSE v.kind END AS by, count(*)::int AS n FROM harness.items i
        -- Only what was said of its last checked version: an objection that was answered did not throw it out.
        LEFT JOIN LATERAL (
          SELECT kind FROM harness.verdicts WHERE item_id = i.id AND decision <> 'pass'
             AND item_version = (SELECT max(item_version) FROM harness.verdicts WHERE item_id = i.id)
           ORDER BY (decision = 'reject') DESC, created_at LIMIT 1) v ON true
       WHERE ${notImportedItemSql(sql, 'i')} AND i.created_at >= ${from} AND i.created_at < ${to} AND i.stage IN ('rejected', 'retired') GROUP BY 1
      UNION ALL SELECT CASE WHEN state = 'undone' OR said ? 'person' OR reason LIKE '% called it bad' THEN 'person' WHEN said ? 'silent' THEN 'nobody' WHEN said ->> 'ended' = 'judge' THEN 'quality' WHEN said ->> 'ended' IN ('answer', 'facts') THEN 'fact' WHEN said ->> 'ended' IN ('write', 'read') THEN 'locale' END, count(*)::int
        FROM harness.type_drafts WHERE ${looked()} AND created_at >= ${from} AND created_at < ${to} AND state IN ('refused', 'dropped', 'undone') GROUP BY 1
      UNION ALL SELECT CASE WHEN state = 'undone' OR said ? 'person' THEN 'person' WHEN state = 'no_clip' THEN 'clip' WHEN said ? 'silent' THEN 'nobody' WHEN said ->> 'ended' = 'facts' THEN 'fact' ELSE 'quality' END, count(*)::int
        FROM harness.goal_boards WHERE created_at >= ${from} AND created_at < ${to} AND state IN ('refused', 'no_clip', 'dropped', 'undone') GROUP BY 1`,
    () => sql<MadeView['days']>`
      SELECT to_char(day, 'YYYY-MM-DD') AS day, sum(n)::int AS n, sum(live)::int AS live, sum(out)::int AS out FROM (
        SELECT (created_at AT TIME ZONE 'Asia/Tbilisi')::date AS day, count(*) AS n, count(*) FILTER (WHERE stage IN ('live', 'resting')) AS live, count(*) FILTER (WHERE stage IN ('rejected', 'retired')) AS out
          FROM harness.items WHERE ${notImportedItemSql(sql)} AND created_at >= ${since} GROUP BY 1
        UNION ALL SELECT (created_at AT TIME ZONE 'Asia/Tbilisi')::date, count(*), count(*) FILTER (WHERE status = 'used'), count(*) FILTER (WHERE status = 'dropped') FROM harness.day_rounds WHERE created_at >= ${since} GROUP BY 1
        UNION ALL SELECT (created_at AT TIME ZONE 'Asia/Tbilisi')::date, count(*), count(*) FILTER (WHERE status = 'added'), count(*) FILTER (WHERE status = 'turned_down') FROM harness.content_write_items WHERE created_at >= ${since} GROUP BY 1
        UNION ALL SELECT (created_at AT TIME ZONE 'Asia/Tbilisi')::date, count(*), count(*) FILTER (WHERE status = 'ready'), count(*) FILTER (WHERE status = 'dropped') FROM sky_shot_questions WHERE source = 'agent' AND created_at >= ${since} GROUP BY 1
        UNION ALL SELECT (created_at AT TIME ZONE 'Asia/Tbilisi')::date, count(*), count(*) FILTER (WHERE state = 'published'), count(*) FILTER (WHERE state IN ('refused', 'dropped', 'undone')) FROM harness.type_drafts WHERE ${looked()} AND created_at >= ${since} GROUP BY 1
        UNION ALL SELECT (created_at AT TIME ZONE 'Asia/Tbilisi')::date, count(*), count(*) FILTER (WHERE state = 'live'), count(*) FILTER (WHERE state IN ('refused', 'no_clip', 'dropped', 'undone')) FROM harness.goal_boards WHERE created_at >= ${since} GROUP BY 1
      ) d GROUP BY 1 ORDER BY 1 DESC`,
  ], 2);
  const by = { fact: 'facts', quality: 'quality', locale: 'languages', person: 'person', nobody: 'nobody', clip: 'clip' } as const;
  const threw = new Map<MadeView['out'][number]['by'], number>();
  for (const o of out) { const who = by[o.by as keyof typeof by] ?? 'rule'; threw.set(who, (threw.get(who) ?? 0) + o.n); }
  return { line: lineOf(line), out: [...threw].map(([who, n]) => ({ by: who, n })).sort((a, b) => b.n - a.n), days: [...days] };
});

interface Names { agent: (slug: string) => string; model: (job: string) => string }
const AT_WORK = ['question-maker', 'fact-checker', 'quality-judge', 'localizer', 'locale-checker', 'day-builder'];

/** Every job on these questions, finished or open, and the AI each finished one ran on. */
async function jobsOn(items: string[], rounds: string[], from: Date): Promise<{ jobs: JobRow[]; models: Map<string, string> }> {
  if (!items.length && !rounds.length) return { jobs: [], models: new Map() };
  const briefs = items.length ? (await sql<Array<{ id: string }>>`SELECT DISTINCT brief_id AS id FROM harness.items WHERE id = ANY(${items}::uuid[]) AND brief_id IS NOT NULL`).map((r) => r.id) : [];
  const about = sql`(j.item_id = ANY(${items}::uuid[]) OR j.day_round_id = ANY(${rounds}::uuid[]) OR (j.kind = 'make' AND j.item_id IS NULL AND j.brief_id = ANY(${briefs}::uuid[])))`;
  const row = sql`j.id, j.kind, j.status, j.agent_slug AS agent, j.item_id, j.brief_id, j.day_round_id, j.finished_at AS at`;
  // Finished ones through harness_jobs_agent_finished, open ones through the small indexes of the queue. An old day does
  // not read everything since: a question is through its steps long before a month is over.
  const until = new Date(from.getTime() + 31 * DAY_MS);
  const jobs = await sql<JobRow[]>`
    SELECT ${row} FROM harness.jobs j WHERE j.agent_slug = ANY(${AT_WORK}) AND j.finished_at >= ${from} AND j.finished_at < ${until} AND j.status = 'done' AND ${about}
    UNION ALL SELECT ${row} FROM harness.jobs j WHERE j.status = 'queued' AND ${about}
    UNION ALL SELECT ${row} FROM harness.jobs j WHERE j.status = 'running' AND j.lease_until > now() AND ${about}`;
  const done = jobs.filter((j) => j.status === 'done').map((j) => j.id);
  const runs = done.length ? await sql<Array<{ job_id: string; model: string }>>`
    SELECT DISTINCT ON (job_id) job_id, model FROM harness.runs WHERE started_at >= ${from} AND started_at < ${until} AND status = 'succeeded' AND job_id = ANY(${done}::uuid[]) ORDER BY job_id, started_at DESC` : [];
  return { jobs: [...jobs], models: new Map(runs.map((r) => [r.job_id, r.model])) };
}

const WHY_NOT: Readonly<Record<KickOffWhy, string>> = {
  waits: 'Kick Off takes it in after two AIs have answered it without seeing our answer. It waits for its turn there.',
  held: 'Not for Kick Off now: a show or the league keeps it.',
  off: 'Kick Off had it and does not ask it any more.',
  practice: 'Not for Kick Off: it is one of the questions kept for the practice games.',
  shape: 'Not for Kick Off: it has a picture, or it is not for ranked games.',
  'said-no': 'The two AIs that check for Kick Off did not both say yes to it.',
  'not-good': 'The quality check did not find it good enough for Kick Off.',
  'not-judged': 'It was written before the rules of Kick Off, and its quality has not been judged by them yet.',
  'no-category': 'Kick Off does not have its category.',
  full: 'Its category is full in Kick Off.',
};
/** Pure: a ready question of the bank that Kick Off does not ask. Only one that is in the queue waits. */
export const notInKickOff = (why: KickOffWhy | undefined, place: Exclude<Place, 'kick_off'> = 'bank'): Pick<MadeStep, 'state' | 'says'> =>
  place === 'hidden' ? { state: 'done', says: 'Its category is hidden, so no game asks it yet.' }
    : place === 'country' ? { state: 'done', says: 'One country’s players get it in their daily games. Kick Off does not ask it.' }
    : place === 'off' ? { state: 'done', says: 'It is not published now, so no game asks it.' }
      : { state: why === 'waits' ? 'waits' : 'done', says: `It is in the question bank, for the games that ask the bank. ${why ? WHY_NOT[why] : 'Kick Off does not ask it.'}` };

async function read(query: MadeQuery & { day: string }): Promise<MadeView> {
  const { from, to } = bounds(query.day);
  const only = query.game && shownAs(query.game);
  const gameIs = only ? sql`AND game = ANY(${[only, only.replace(/-/g, '_'), ...(only === shownAs('ranked') ? ['ranked'] : [])]}::text[])` : sql``;
  const [counted, listed, agents, frame] = await boundedAll([
    () => sql<Array<{ game: string; state: MadeState; n: number }>>`SELECT game, state, count(*)::int AS n FROM (${listOf(from, to)}) l GROUP BY 1, 2`,
    () => sql<Listed[]>`SELECT source, id, game, state, at FROM (${listOf(from, to)}) l WHERE true ${query.state ? sql`AND state = ${query.state}` : sql``} ${gameIs} ORDER BY at DESC, id LIMIT ${SHELF_PAGE} OFFSET ${query.page * SHELF_PAGE}`,
    agentsNow,
    () => frameOf(query.day),
  ], 2);
  const ids = (source: Source) => listed.filter((l) => l.source === source).map((l) => l.id);
  const { jobs, models } = await jobsOn(ids('bank'), ids('round'), from);
  const nameOf = new Map(agents.map((a) => [a.slug, a.name]));
  const names: Names = { agent: (slug) => nameOf.get(slug) ?? slug, model: (job) => models.get(job) ?? '' };
  const parts = await boundedAll([() => bankItems(ids('bank'), jobs, names), () => roundItems(ids('round'), jobs, names), () => kickoffItems(ids('kickoff')), () => skyItems(ids('sky')), () => typesItems(ids('types'), names), () => goalItems(ids('goals'), names)], 2);
  const [bank, round, kickoff, sky, types, goals] = parts;
  const found = { bank, round, kickoff, sky, types, goals };
  const through = listed.filter((l) => l.source === 'bank' && l.state === 'live').map((l) => l.id);
  const places = new Map(through.length ? (await sql<Array<{ id: string; place: Place }>>`SELECT i.id::text AS id, ${placeSql(sql, sql`i.question_id`)} AS place FROM harness.items i WHERE i.id = ANY(${through}::uuid[])`).map((r) => [r.id, r.place]) : []);
  const whyNot = await whyNotInKickOff([...bank].flatMap(([id, b]) => (b.item.live && places.get(id) === 'bank' ? [b.item.id] : [])));
  const key = (game: string) => gameKey(game) ?? game;
  // Marks keep the key of the bank (`game`); the name and the filter say what it was written for.
  const shown = (game: string) => shownAs(key(game));
  const gameName = (game: string) => GAMES.find((g) => g.key === shown(game))?.name ?? shown(game);
  const byGame = new Map<string, { n: number; live: number }>();
  const counts: MadeView['counts'] = { all: 0, moving: 0, live: 0, out: 0, person: 0 };
  for (const c of counted) {
    const had = byGame.get(shown(c.game)) ?? { n: 0, live: 0 };
    byGame.set(shown(c.game), { n: had.n + c.n, live: had.live + (c.state === 'live' ? c.n : 0) });
    if (only && shown(c.game) !== only) continue;
    counts[c.state] += c.n;
    counts.all += c.n;
  }
  return {
    at: new Date().toISOString(), day: query.day, counts, ...frame, page: query.page, total: query.state ? counts[query.state] : counts.all,
    games: [...byGame].map(([k, v]) => ({ key: k, name: gameName(k), ...v })).sort((a, b) => b.n - a.n),
    items: listed.flatMap((l) => {
      const x = found[l.source].get(l.id);
      if (!x) return [];
      const place = l.source === 'bank' && l.state === 'live' ? places.get(l.id) ?? 'off' : undefined;
      const steps = place && place !== 'kick_off' ? x.steps.map((s) => (s.key === 'game' ? { ...s, ...notInKickOff(whyNot.get(x.item.id), place) } : s)) : x.steps;
      return [{ id: `${l.source}:${l.id}`, game: key(l.game), gameName: gameName(l.game), inKickOff: place === 'kick_off', ...(place && { place }), state: l.state, at: l.at.toISOString(), ...x, steps }];
    }),
  };
}

/** A question as players of one language read it. The answers stand in the order of the English ones. */
export interface MadeText { title: string; lines: ShelfItem['lines']; note: string }
/** Pure: a question of the bank in every language it is written in. */
export function textsOf(payload: unknown): Record<string, MadeText> {
  const { prompt, options, explanation } = (payload ?? {}) as { prompt?: Record<string, string>; options?: Array<{ text?: Record<string, string>; is_correct?: boolean }>; explanation?: Record<string, string> };
  return Object.fromEntries(ROOM_LOCALES.filter((l) => prompt?.[l]?.trim()).map((l) => [l, {
    title: prompt![l]!, lines: (options ?? []).map((o) => ({ text: o.text?.[l] ?? '', mark: o.is_correct === true ? 'right' as const : 'wrong' as const })), note: explanation?.[l] ?? '',
  }]));
}

const cache = ttlCache<string, MadeView>(15_000);

export const madeToday = {
  /** Its marks are read per person, so the shared copy never holds one. */
  async view(query: MadeQuery, userId?: string | null, now: Date = new Date()): Promise<MadeView> {
    const q = { ...query, day: query.day ?? dayInGeorgia(now) };
    const view = await cache.get(JSON.stringify([q.day, q.state, q.game, q.page]), () => read(q));
    const places = new Map<string, MadeItem[]>();
    for (const i of view.items) if (i.shelf) places.set(`${i.game}|${i.shelf}`, [...(places.get(`${i.game}|${i.shelf}`) ?? []), i]);
    const marked = new Map<string, ShelfItem>();
    for (const list of places.values()) {
      const page = await contentMarks.onPage(list[0]!.game, list[0]!.shelf!, { total: list.length, items: list.map((i) => i.item) }, userId);
      list.forEach((i, n) => marked.set(i.id, page.items[n]!));
    }
    return { ...view, items: view.items.map((i) => ({ ...i, item: marked.get(i.id) ?? i.item })) };
  },
  async texts(id: string): Promise<{ texts: Record<string, MadeText> }> {
    const [item] = await sql<Array<{ payload: unknown }>>`SELECT payload FROM harness.items WHERE id = ${id}`;
    if (!item) throw new NotFoundError('No such question');
    return { texts: textsOf(item.payload) };
  },
  clearCache: (): void => { cache.clear(); frameCache.clear(); },
};
