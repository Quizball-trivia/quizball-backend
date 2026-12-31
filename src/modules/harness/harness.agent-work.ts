import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { ttlCache } from '../hq/hq.cache.js';
import { boundedAll } from '../hq/hq.concurrency.js';
import { agentsNow, modelNow, type AgentNow } from './harness.flow.js';
import { SHELVES, whyFailed, type ShelfItem } from './harness.game-shelves.js';
import { isAbout } from './harness.days.judge.js';
import { asOne } from './harness.quality.js';
import { READ_PLACES } from './harness.quality-rules.js';
import { contentMarks } from './harness.marks.js';
import { COUNTED, doing, gameKey, madeOf, NOTHING, outputsOf, WORK_KINDS, type AgentOutput, type DoneJob, type Found, type MadeCount, type OpenJob, type WorkSort } from './harness.agent-outputs.js';

// HQ → Content → Agents: what every content agent does now, what it made in the last 24 hours, and its latest work.
//
// Both reads go agent by agent through harness_jobs_agent_finished (20261226150000).

export interface AgentWork {
  agent: string;
  /** The AI of its latest run; `standIn`: another one than it is set to. */
  model: string;
  standIn: boolean;
  now: Array<{ id: string; doing: string; game: string | null; since: string }>;
  queued: number;
  made: MadeCount[];
  failed: number;
  lastAt: string | null;
  /** Its latest job failed, however long ago, and why. Null when the latest one went well. */
  failing: string | null;
}
export interface AgentsWork { at: string; hours: 24; made: Record<WorkSort, number>; failed: number; agents: AgentWork[] }

interface EndedRow { agent: string; kind: string; status: 'done' | 'failed'; jobs: number; n: number }
/** The latest job an agent finished, of any age. */
interface LastRow { agent: string; status: 'done' | 'failed'; at: Date; error: string | null }
interface NowRow extends OpenJob { id: string; agent: string; since: Date }

const BANK_KINDS = new Set(['plan', 'make', 'fact_check', 'quality_judge', 'localize', 'locale_check', 'content_repair']);
/** Pure: the game a running job is for. The question bank is written for Kick Off. */
export const gameOf = (j: Pick<OpenJob, 'kind' | 'game' | 'line'>): string | null =>
  BANK_KINDS.has(j.kind) || j.kind === 'content_check' || j.kind === 'content_write' ? 'zone-match' : j.kind === 'show_check' ? 'orshabatoba' : gameKey(j.game);

/** Its last try failed and the next one waits for room: nothing is broken. (HQ's page knows it by the word "limit".) */
const NO_ACCOUNT = 'Its AI accounts are at their limit. It goes on by itself when one is free';
/** Pure: the counted rows as one line per agent. */
export function workOf(agents: ReadonlyArray<Pick<AgentNow, 'slug' | 'provider' | 'model' | 'used' | 'usedProvider'>>, ended: readonly EndedRow[], lasts: readonly LastRow[], open: readonly NowRow[], queued: ReadonlyArray<{ agent: string; n: number; /** All of them wait for an AI account with room. */ seatless?: boolean }>): AgentWork[] {
  return agents.flatMap((a): AgentWork[] => {
    const mine = ended.filter((r) => r.agent === a.slug);
    const now = open.filter((j) => j.agent === a.slug);
    const { n: waits = 0, seatless = false } = queued.find((q) => q.agent === a.slug) ?? {};
    const last = lasts.find((r) => r.agent === a.slug);
    if (!mine.length && !now.length && !waits && !last) return [];
    return [{
      agent: a.slug, ...modelNow(a), queued: waits,
      now: now.map((j) => ({ id: j.id, doing: doing(j), game: gameOf(j), since: j.since.toISOString() })),
      made: madeOf(mine.filter((r) => r.status === 'done')), failed: mine.filter((r) => r.status === 'failed').reduce((t, r) => t + r.jobs, 0),
      lastAt: last?.at.toISOString() ?? null, failing: last?.status !== 'failed' ? null : seatless ? NO_ACCOUNT : whyFailed(last.error) || 'No reason was kept',
    }];
  });
}

const endedCache = ttlCache<'day', { ended: EndedRow[]; lasts: LastRow[] }>(30_000);
const openCache = ttlCache<'now', AgentsWork>(5_000);
const latestCache = ttlCache<string, AgentOutput[]>(30_000);

/** A job that did something: not one that found its work already done or changed. */
const did = () => sql`j.kind = ANY(${WORK_KINDS}) AND j.status IN ('done', 'failed') AND j.finished_at IS NOT NULL AND NOT coalesce(j.result ?| ARRAY['skipped', 'stale'], false)`;

/** What ended in the last day, added up by the database: one row per agent, kind and outcome; and the latest job of each agent. */
async function lastDay(): Promise<{ ended: EndedRow[]; lasts: LastRow[] }> {
  const counted = sql.json(COUNTED);
  const [ended, lasts] = await boundedAll([
    () => sql<EndedRow[]>`
      SELECT agent, kind, status, count(*)::int AS jobs,
             coalesce(sum(CASE
               WHEN status <> 'done' OR (result ? 'dropped' AND kind IN ('round_write', 'round_localize')) THEN 0
               WHEN NOT ${counted}::jsonb ? kind THEN 1
               WHEN jsonb_typeof(result -> (${counted}::jsonb ->> kind)) = 'number' THEN (result ->> (${counted}::jsonb ->> kind))::numeric
               WHEN jsonb_typeof(result -> (${counted}::jsonb ->> kind)) = 'array' THEN jsonb_array_length(result -> (${counted}::jsonb ->> kind))
               ELSE 0 END), 0)::int AS n
        FROM (SELECT a.slug AS agent, j.status, j.result,
                     CASE WHEN j.kind = 'make' AND j.item_id IS NOT NULL THEN 'rewrite' WHEN j.kind <> 'answer_hunt' THEN j.kind WHEN j.input ->> 'step' = 'check' THEN 'hunt_check' ELSE 'hunt' END AS kind
                FROM harness.agents a JOIN harness.jobs j ON j.agent_slug = a.slug
               WHERE j.finished_at > now() - interval '24 hours' AND ${did()}) d
       GROUP BY 1, 2, 3`,
    () => sql<LastRow[]>`
      SELECT a.slug AS agent, l.status, l.finished_at AS at, CASE WHEN l.status = 'failed' THEN left(l.error, 2000) END AS error FROM harness.agents a CROSS JOIN LATERAL (
        SELECT j.status, j.finished_at, j.error FROM harness.jobs j WHERE j.agent_slug = a.slug AND j.finished_at > now() - interval '60 days' AND ${did()} ORDER BY j.finished_at DESC LIMIT 1) l`,
  ], 2);
  return { ended: [...ended], lasts: [...lasts] };
}

async function work(now: Date): Promise<AgentsWork> {
  const [{ ended, lasts }, open, queued, agents] = await boundedAll([
    () => endedCache.get('day', lastDay),
    // A job whose lease ran out has no worker any more, whatever its row says.
    () => sql<NowRow[]>`
      SELECT j.id, j.agent_slug AS agent, j.kind, coalesce(d.game, j.input ->> 'game') AS game, coalesce(j.started_at, j.created_at) AS since, coalesce(j.input ->> 'step', j.input ->> 'line', j.input ->> 'beat') AS line,
             coalesce(d.subject, c.name ->> 'en', j.input -> 'category' -> 'name' ->> 'en', CASE WHEN j.kind IN ('quality_read', 'doubt_check') THEN j.input ->> 'name' END) AS about,
             coalesce(b.difficulty, i.difficulty) AS level, j.item_id IS NOT NULL AS again,
             CASE WHEN j.kind = 'make' THEN b.count ELSE (SELECT jsonb_array_length(l) FROM unnest(ARRAY[j.input -> 'questions', j.input -> 'items', j.input -> 'indexes', j.input -> 'moves']) l WHERE jsonb_typeof(l) = 'array' LIMIT 1) END AS n
        FROM harness.jobs j LEFT JOIN harness.items i ON i.id = j.item_id LEFT JOIN harness.briefs b ON b.id = j.brief_id
        LEFT JOIN categories c ON c.id = coalesce(i.category_id, b.category_id) LEFT JOIN harness.day_rounds d ON d.id = j.day_round_id
       WHERE j.status = 'running' AND j.lease_until > now() AND j.kind = ANY(${WORK_KINDS}) ORDER BY j.started_at DESC LIMIT 40`,
    () => sql<Array<{ agent: string; n: number; seatless: boolean }>>`SELECT agent_slug AS agent, count(*)::int AS n, bool_and(coalesce(error, '') LIKE 'waiting for an account%') AS seatless FROM harness.jobs WHERE status = 'queued' AND kind = ANY(${WORK_KINDS}) GROUP BY 1`,
    agentsNow,
  ], 2);
  const list = workOf(agents, ended, lasts, open, queued);
  const total = (sort: WorkSort) => list.reduce((t, a) => t + a.made.filter((m) => m.sort === sort).reduce((n, m) => n + m.n, 0), 0);
  return { at: now.toISOString(), hours: 24, made: { plan: total('plan'), write: total('write'), check: total('check'), translate: total('translate') }, failed: list.reduce((t, a) => t + a.failed, 0), agents: list };
}

/** How many are shown, and how many jobs are looked through for them: a job makes one thing or some twenty. */
const SHOWN = 10;
const JOBS = 12;
/** What these did is told by what they were given, which is long and read only for the jobs that are shown. */
const TOLD_BY_INPUT = ['content_check', 'show_check', 'day_judge', 'quality_read', 'doubt_check', 'answer_hunt', 'types_judge', 'types_answer', 'types_facts', 'types_write', 'types_read', 'goal_draw', 'goal_check', 'goal_facts', 'goal_read', 'goal_look'];

async function doneJobs(agent: string): Promise<DoneJob[]> {
  const rows = await sql<Array<Omit<DoneJob, 'input'>>>`
    SELECT j.id, j.kind, j.result, j.item_id, j.brief_id, j.day_round_id, j.content_round_id, j.write_request_id, j.show_pack_id, j.idea_id, j.ask_id, j.finished_at AS at
      FROM harness.jobs j WHERE j.agent_slug = ${agent} AND j.finished_at > now() - interval '60 days' AND j.status = 'done' AND ${did()}
     ORDER BY j.finished_at DESC LIMIT ${JOBS}`;
  const told: string[] = [];
  let shown = 0;
  for (const r of rows) {
    if (shown >= SHOWN) break;
    if (TOLD_BY_INPUT.includes(r.kind)) told.push(r.id);
    const said = (r.result as Record<string, unknown> | null)?.[r.kind === 'answer_hunt' ? 'answers' : COUNTED[r.kind] ?? ''];
    const n = Array.isArray(said) ? said.length : Number(said ?? 1);
    shown += Number.isFinite(n) ? n : 0;
  }
  const inputs = new Map(told.length ? (await sql<Array<{ id: string; input: unknown }>>`SELECT id, input FROM harness.jobs WHERE id = ANY(${told}::uuid[])`).map((r) => [r.id, r.input]) : []);
  return rows.filter((r) => !TOLD_BY_INPUT.includes(r.kind) || inputs.has(r.id)).map((r) => ({ ...r, input: inputs.get(r.id) ?? null }));
}

async function findings(jobs: readonly DoneJob[]): Promise<Found> {
  const ids = (key: 'item_id' | 'brief_id' | 'day_round_id' | 'content_round_id' | 'write_request_id' | 'show_pack_id' | 'idea_id' | 'ask_id', ...kinds: string[]) =>
    [...new Set(jobs.filter((j) => !kinds.length || kinds.includes(j.kind)).flatMap((j) => (j[key] ? [j[key]!] : [])))];
  const of = (kind: string) => jobs.filter((j) => j.kind === kind);
  const text = (j: DoneJob, key: string) => String((j.input as Record<string, unknown> | null)?.[key] ?? '');
  const [items, made, plans, planned] = [ids('item_id'), ids('brief_id', 'make'), ids('brief_id', 'plan'), of('round_plan').map((j) => j.id)];
  const [rounds, blind, repairs, scouted] = [ids('day_round_id'), ids('content_round_id', 'content_check'), ids('content_round_id', 'content_repair'), of('idea_scout').map((j) => j.id)];
  // Only what these jobs touch is asked for, so opening an agent costs one to three small reads.
  const read = async <T>(wanted: readonly unknown[], query: () => PromiseLike<T[]>): Promise<T[]> => (wanted.length ? [...(await query())] : []);
  const found: Found = { ...NOTHING };
  await boundedAll([
    async () => { found.items = await read([...items, ...made], () => sql<Found['items']>`
      SELECT i.id, i.brief_id, i.stage, i.difficulty, i.payload, i.question_id, i.created_at, i.revise_count, i.scope, c.name ->> 'en' AS category FROM harness.items i LEFT JOIN categories c ON c.id = i.category_id
       WHERE i.id = ANY(${items}::uuid[]) ${made.length ? sql`OR i.brief_id = ANY(${made}::uuid[])` : sql``} ORDER BY i.created_at DESC LIMIT 60`); },
    async () => { found.verdicts = await read(items, () => sql<Found['verdicts']>`SELECT job_id, decision, score, issues FROM harness.verdicts WHERE item_id = ANY(${items}::uuid[])`); },
    async () => { found.briefs = await read(plans, () => sql<Found['briefs']>`SELECT b.id, b.difficulty, b.count, b.plan, c.name ->> 'en' AS category FROM harness.briefs b LEFT JOIN categories c ON c.id = b.category_id WHERE b.id = ANY(${plans}::uuid[])`); },
    async () => { found.rounds = await read([...rounds, ...planned], () => sql<Found['rounds']>`
      SELECT id, game, status, difficulty, subject, hint, note, draft, checked, used_on::text AS used_on, created_at, plan_job_id FROM harness.day_rounds WHERE id = ANY(${rounds}::uuid[]) OR plan_job_id = ANY(${planned}::uuid[]) LIMIT 60`); },
    async () => { found.answers = await read(blind, () => sql<Found['answers']>`SELECT a.round_id, a.checker, r.asked, a.items FROM harness.content_round_answers a JOIN harness.content_rounds r ON r.id = a.round_id WHERE a.round_id = ANY(${blind}::uuid[])`); },
    async () => { const w = ids('write_request_id'); found.written = await read(w, () => sql<Found['written']>`
      SELECT w.request_id, w.item_id, w.status, w.note, w.difficulty, w.payload, w.created_at, p.enabled FROM harness.content_write_items w LEFT JOIN room_pool p ON p.game = w.game AND p.item_id = w.item_id
       WHERE w.request_id = ANY(${w}::uuid[]) ORDER BY w.created_at DESC LIMIT 60`); },
    async () => { found.repairs = await read(repairs, () => sql<Found['repairs']>`SELECT round_id, question_id, state, before, after, note FROM harness.question_repairs WHERE round_id = ANY(${repairs}::uuid[])`); },
    async () => { const p = ids('show_pack_id'); found.packs = await read(p, () => sql<Found['packs']>`SELECT id, event_date::text AS day, questions FROM harness.show_packs WHERE id = ANY(${p}::uuid[])`); },
    async () => { const i = ids('idea_id'); found.ideas = await read([...i, ...scouted], () => sql<Found['ideas']>`SELECT id, job_id, title, detail, status FROM harness.ideas WHERE id = ANY(${i}::uuid[]) OR job_id = ANY(${scouted}::uuid[]) ORDER BY created_at DESC LIMIT 40`); },
    async () => { const a = ids('ask_id'); found.asks = await read(a, () => sql<Found['asks']>`SELECT id, message, reply FROM harness.asks WHERE id = ANY(${a}::uuid[])`); },
    async () => { const h = of('answer_hunt').map((j) => text(j, 'hunt')); found.hunts = await read(h, () => sql<Found['hunts']>`SELECT id, answers, refused, checked FROM harness.answer_hunts WHERE id::text = ANY(${h}::text[])`); },
    async () => { const d = jobs.filter((j) => j.kind.startsWith('types_')).flatMap((j) => ((j.input as { items?: Array<{ id: string }> } | null)?.items ?? []).map((i) => i.id)).filter((x) => /^[0-9a-f-]{36}$/.test(x)); found.drafts = await read(d, () => sql<Found['drafts']>`
      SELECT id, question_id, kind, state, before, after, said, reason, undone_by, job_id FROM harness.type_drafts WHERE id = ANY(${d}::uuid[])`); },
    async () => { const g = jobs.filter((j) => j.kind.startsWith('goal_')).map((j) => text(j, 'board')).filter((x) => /^[0-9a-f-]{36}$/.test(x)); found.goals = await read(g, () => sql<Found['goals']>`
      SELECT b.id, b.goal_id, b.state, b.said, b.reason, b.rounds, b.decided_by, b.updated_at, b.job_id, g.scorer, g.match_label, g.year, g.difficulty, g.status AS goal_status, g.title, g.options
        FROM harness.goal_boards b JOIN goal_choreographies g ON g.id = b.goal_id WHERE b.id = ANY(${g}::uuid[])`); },
    async () => { const d = of('doubt_check').map((j) => text(j, 'check')).filter((x) => /^[0-9a-f-]{36}$/.test(x)); found.doubts = await read(d, () => sql<Found['doubts']>`SELECT id, game, shelf, item_id, title, doubt, opinions FROM harness.doubt_checks WHERE id = ANY(${d}::uuid[])`); },
    async () => { const t = [...of('transfer_news'), ...of('transfer_played')].map((j) => j.id); found.transfers = await read(t, () => sql<Found['transfers']>`SELECT job_id, result -> 'moves' AS moves, result -> 'men' AS men FROM harness.transfer_rounds WHERE job_id = ANY(${t}::uuid[])`); },
    async () => { const r = of('day_judge').map((j) => text(j, 'reading')).filter((x) => /^[0-9a-f-]{36}$/.test(x)); found.readings = await read(r, () => sql<Found['readings']>`SELECT id, answer FROM harness.day_readings WHERE id = ANY(${r}::uuid[])`); },
    async () => {
      for (const j of of('quality_read')) {
        const said = ((j.input as { items?: Array<{ id: string }> } | null)?.items ?? []).map((i) => i.id);
        found.read = [...found.read, ...(await read(said, () => sql<Found['read']>`
          SELECT game, shelf, item_id, title, lines, tags, made_by, verdict, reasons, doubt, why FROM harness.quality_readings WHERE game = ${text(j, 'game')} AND shelf = ${text(j, 'shelf')} AND item_id = ANY(${said}::text[])`))];
      }
    },
  ], 2);
  return found;
}

/** What the Day Judge read (`judged`: his jobs) as players get it, once its day is stored: only then can the team mark it. */
async function asStored(outputs: readonly AgentOutput[], judged: ReadonlySet<string>): Promise<AgentOutput[]> {
  const days = new Map<string, ShelfItem[]>();
  const place = (o: AgentOutput) => `${o.game}|${o.item.id.slice(0, 10)}`;
  const isPuzzle = (o: AgentOutput) => o.game !== null && judged.has(o.id.slice(0, o.id.indexOf(':')));
  for (const o of outputs) {
    if (!o.game || !isPuzzle(o) || days.has(place(o))) continue;
    const { items } = await SHELVES.days.items(o.game, { group: o.item.id.slice(0, 10), page: 0 }).catch((error: unknown) => { logger.warn({ err: error, game: o.game }, 'A stored day is unavailable'); return { items: [] as ShelfItem[] }; });
    days.set(place(o), READ_PLACES.some((p) => p.whole && p.game === o.game && p.shelf === 'days') ? asOne(items) : items);
  }
  return outputs.map((o) => {
    const now = isPuzzle(o) ? days.get(place(o))?.find((i) => i.id === o.item.id) : undefined;
    // Another puzzle may stand there since.
    return now && isAbout(now.title, [o.item.title, ...o.item.lines.map((l) => l.text)].join(' ')) ? { ...o, shelf: 'days' as const, item: { ...now, note: '', tags: o.item.tags } } : o;
  });
}

async function latest(agent: string): Promise<AgentOutput[]> {
  const jobs = await doneJobs(agent);
  const found = await findings(jobs);
  const out = jobs.flatMap((j) => outputsOf(j, found)).slice(0, SHOWN);
  return asStored(out, new Set(jobs.filter((j) => j.kind === 'day_judge').map((j) => j.id)));
}

export const agentWork = {
  view: (now: Date = new Date()): Promise<AgentsWork> => openCache.get('now', () => work(now)),

  /** Its latest work, newest first, with what the team said of each: a person's own mark is never kept in the shared cache. */
  async latest(agent: string, userId?: string | null): Promise<{ agent: string; outputs: AgentOutput[] }> {
    const outputs = await latestCache.get(agent, () => latest(agent));
    const places = new Map<string, AgentOutput[]>();
    for (const o of outputs) if (o.game && o.shelf) places.set(`${o.game}|${o.shelf}`, [...(places.get(`${o.game}|${o.shelf}`) ?? []), o]);
    const marked = new Map<string, ShelfItem>();
    for (const list of places.values()) {
      const page = await contentMarks.onPage(list[0]!.game!, list[0]!.shelf!, { total: list.length, items: list.map((o) => o.item) }, userId);
      list.forEach((o, i) => marked.set(o.id, page.items[i]!));
    }
    return { agent, outputs: outputs.map((o) => ({ ...o, item: marked.get(o.id) ?? o.item })) };
  },

  clearCache(): void {
    endedCache.clear();
    openCache.clear();
    latestCache.clear();
  },
};
