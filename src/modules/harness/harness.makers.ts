import { z } from 'zod';
import { config } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { AuthorizationError, ConflictError, NotFoundError, ValidationError } from '../../core/errors.js';
import { boundedAll } from '../hq/hq.concurrency.js';
import { hqService, requireFounder } from '../hq/hq.service.js';
import { harnessRepo } from './harness.repo.js';
import { reportMaker, setSwitch, type MakerReport } from './harness.maker-switches.js';
import { checksConfigured } from '../open-answers/open-answers.check.js';
import { makerInfo, OUTSIDE_MAKERS, type MakerHost, type MakerInfo } from './harness.makers.list.js';

// The makers outside HQ's own agents: what each one is (harness.makers.list.ts), whether it may run, and what it last
// said. A machine calls `sync` before a run ("may I?") and after it ("this is what happened"); the game server reads
// the same switches for its own sweepers.

export const makerParamSchema = z.object({ id: z.string().refine((id) => makerInfo(id) !== undefined, 'Unknown maker') });
export const switchMakerBodySchema = z.object({ on: z.boolean() }).strict();
export const agentSlugParamSchema = z.object({ slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,40}$/) });

const word = z.string().trim().transform((s) => s.slice(0, 300)).default('');
/** One run's own name: its start and its end carry the same. */
const run = z.string().max(80).optional();
export const makerSyncBodySchema = z.object({
  /** Which makers the machine asks about. One that does not live there gets no answer. */
  ask: z.array(z.string().max(60)).max(60).default([]),
  /** Take what "Run now" asked for: the caller starts it. */
  take: z.boolean().default(false),
  reports: z.array(z.discriminatedUnion('event', [
    z.object({ id: z.string().max(60), event: z.literal('start'), says: word, run }),
    z.object({ id: z.string().max(60), event: z.literal('alive'), says: word }),
    z.object({ id: z.string().max(60), event: z.literal('end'), result: z.enum(['ok', 'failed', 'nothing']), says: word, run, secondsAgo: z.number().int().min(0).max(30 * 86_400).default(0) }),
  ])).max(60).default([]),
}).strict();
export type MakerSync = z.infer<typeof makerSyncBodySchema>;

/** A "Run now" nobody took for this long is forgotten: a machine that wakes up hours later must not start it. */
const RUN_ASK_MS = 15 * 60_000;
/** A run that never said it ended is not running any more. */
const RUN_MAX_MS = 6 * 60 * 60_000;

interface Row {
  id: string; on_switch: boolean; switched_by: string | null; switched_at: Date | null; run_asked_at: Date | null;
  connected_at: Date | null; seen_at: Date | null; started_at: Date | null; finished_at: Date | null; result: 'ok' | 'failed' | 'nothing' | null; last_ok_at: Date | null; says: string; first_run_at: Date | null;
}
interface RunRow { maker_id: string; finished_at: Date; result: 'ok' | 'failed' | 'nothing'; says: string }

/**
 * running · asked: "Run now" waits for its machine · ok · nothing: ran and brought nothing in · failed, or never ended · late: silent for
 * too long · off · silent: it has never reported to HQ · hand: started by a person, so there is nothing to follow.
 */
export type MakerState = 'running' | 'asked' | 'ok' | 'nothing' | 'failed' | 'late' | 'off' | 'silent' | 'hand';

const askOpen = (row: Pick<Row, 'run_asked_at'>, now: Date): boolean => row.run_asked_at !== null && now.getTime() - row.run_asked_at.getTime() < RUN_ASK_MS;

/** The makers inside the game server that its settings can turn off: with one off, HQ's switch changes nothing. */
const SETTINGS: Readonly<Record<string, () => boolean>> = {
  'live-answer-check': checksConfigured,
  'sky-shot-learner': () => checksConfigured() && config.ANSWER_LEARNING_ENABLED,
  'sky-shot-days': () => config.SKY_SHOT_DAYS_AHEAD > 0,
  'ttt-difficulty': () => config.FOOTBALL_GRID_CONTENT_ENABLED,
  'ttt-labels': () => config.FOOTBALL_GRID_CONTENT_ENABLED,
};

/** Whether its switch reaches it. The game server reads the switches itself; a machine must have asked once. */
export const isConnected = (info: MakerInfo, row: Pick<Row, 'connected_at'> | undefined): boolean => (info.host === 'game' ? (SETTINGS[info.id]?.() ?? true) : Boolean(row?.connected_at));

/** Pure: what one maker is doing, from its last words. */
export function makerStateOf(info: MakerInfo, row: Row | undefined, now: Date): MakerState {
  if (info.host === 'hand') return 'hand';
  const open = Boolean(row?.started_at && (!row.finished_at || row.finished_at < row.started_at));
  if (open && now.getTime() - (row!.seen_at ?? row!.started_at!).getTime() < RUN_MAX_MS) return 'running';
  const connected = isConnected(info, row);
  if (!row || (info.host === 'game' && !connected)) return 'silent';
  if (!row.on_switch && connected) return 'off';
  if (askOpen(row, now)) return 'asked';
  if (!row.seen_at) return 'silent';
  if (open) return 'failed';
  // One missed run may be a slow one: late is twice the usual time, counted anew when it is switched on again.
  const since = Math.max(row.seen_at.getTime(), row.switched_at?.getTime() ?? 0);
  if (info.every !== null && now.getTime() - since > 2 * info.every * 60_000) return 'late';
  return row.result ?? 'ok';
}

export interface MakerView extends MakerInfo {
  isOn: boolean;
  /** False: its machine has never asked HQ, or a setting of the game server keeps it off. The switch would do nothing. */
  connected: boolean;
  state: MakerState;
  switchedBy: string | null;
  switchedAt: string | null;
  seenAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  lastOkAt: string | null;
  /** The oldest run still kept. `runs` holds only the last ones. */
  firstRunAt: string | null;
  says: string;
  runs: Array<{ at: string; result: 'ok' | 'failed' | 'nothing'; says: string }>;
}
const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);

export function makerViewOf(info: MakerInfo, row: Row | undefined, runs: readonly RunRow[], now: Date): MakerView {
  return {
    ...info, isOn: row?.on_switch ?? true, connected: isConnected(info, row), state: makerStateOf(info, row, now), switchedBy: row?.switched_by ?? null, switchedAt: iso(row?.switched_at),
    seenAt: iso(row?.seen_at), startedAt: iso(row?.started_at), finishedAt: iso(row?.finished_at), lastOkAt: iso(row?.last_ok_at), firstRunAt: iso(row?.first_run_at), says: row?.says ?? '',
    runs: runs.filter((r) => r.maker_id === info.id).map((r) => ({ at: r.finished_at.toISOString(), result: r.result, says: r.says })),
  };
}

const known = (id: string): MakerInfo => {
  const info = makerInfo(id);
  if (!info) throw new NotFoundError('Unknown maker');
  return info;
};

const note = (text: string) => harnessRepo.note('steering', text).catch(() => undefined);

export const makersService = {
  async list(now: Date = new Date()): Promise<{ at: string; makers: MakerView[] }> {
    // Something that works every hour reports from every server, so a day of it is more than the last 26 lines.
    const [rows, runs] = await boundedAll([
      () => sql<Row[]>`SELECT m.*, (SELECT min(finished_at) FROM harness.maker_runs r WHERE r.maker_id = m.id) AS first_run_at FROM harness.makers m`,
      () => sql<RunRow[]>`
        SELECT r.maker_id, r.finished_at, r.result, r.says FROM harness.makers m
        CROSS JOIN LATERAL (
          SELECT x.maker_id, x.finished_at, x.result, x.says, row_number() OVER (ORDER BY x.finished_at DESC) AS place FROM harness.maker_runs x
           WHERE x.maker_id = m.id ORDER BY x.finished_at DESC LIMIT 150) r
        WHERE r.place <= 26 OR r.finished_at > ${now}::timestamptz - interval '25 hours'
        ORDER BY r.maker_id, r.finished_at DESC`,
    ], 1);
    const by = new Map(rows.map((r) => [r.id, r]));
    return { at: now.toISOString(), makers: OUTSIDE_MAKERS.map((m) => makerViewOf(m, by.get(m.id), runs, now)) };
  },

  async setOn(id: string, on: boolean, userId: string | null | undefined) {
    const me = await hqService.actingMember(userId);
    requireFounder(me, 'turn a maker on or off');
    const info = known(id);
    if (info.control !== 'switch') throw new ValidationError(info.control === 'own' ? 'It has its own switch, outside this list' : 'A person starts it: there is nothing to switch');
    const [row] = await sql<Row[]>`SELECT * FROM harness.makers WHERE id = ${id}`;
    if (!isConnected(info, row)) throw new ConflictError(info.host === 'game' ? 'A setting of the game server keeps it off, so the switch would change nothing.' : 'Its machine does not ask HQ yet, so the switch would change nothing.');
    await sql`
      INSERT INTO harness.makers (id, on_switch, switched_by, switched_at) VALUES (${id}, ${on}, ${me.name}, now())
      ON CONFLICT (id) DO UPDATE SET on_switch = excluded.on_switch, switched_by = excluded.switched_by, switched_at = excluded.switched_at,
        run_asked_at = CASE WHEN excluded.on_switch THEN harness.makers.run_asked_at END`;
    setSwitch(id, on);
    await note(`${me.name} turned ${info.name} ${on ? 'on' : 'off'}`);
    return { id, on };
  },

  async runNow(id: string, userId: string | null | undefined, now: Date = new Date()) {
    const me = await hqService.actingMember(userId);
    requireFounder(me, 'start a maker');
    const info = known(id);
    if (!info.canRun) throw new ValidationError('It cannot be started from here');
    const [row] = await sql<Row[]>`SELECT * FROM harness.makers WHERE id = ${id}`;
    const state = makerStateOf(info, row, now);
    if (state === 'off') throw new ConflictError('It is switched off. Turn it on first.');
    if (state === 'running') throw new ConflictError('It is running already.');
    if (!isConnected(info, row)) throw new ConflictError('Its machine is not connected to HQ yet.');
    await sql`UPDATE harness.makers SET run_asked_at = ${now} WHERE id = ${id}`;
    await note(`${me.name} started ${info.name}`);
    return { id, asked: true };
  },

  /** One of HQ's own agents. A paused one takes no new job; the job in its hands is finished. */
  async setAgent(slug: string, on: boolean, userId: string | null | undefined) {
    const me = await hqService.actingMember(userId);
    requireFounder(me, 'turn an agent on or off');
    const [row] = await sql<Array<{ name: string }>>`UPDATE harness.agents SET status = ${on ? 'active' : 'paused'} WHERE slug = ${slug} AND status <> 'archived' RETURNING name`;
    if (!row) throw new NotFoundError('Agent not found');
    await note(`${me.name} turned ${row.name} ${on ? 'on' : 'off'}`);
    return { slug, on };
  },

  /** A machine: what happened, may these run, and what should be started now. */
  async sync(host: MakerHost, body: MakerSync, now: Date = new Date()): Promise<{ makers: Array<{ id: string; on: boolean; run: boolean }> }> {
    const mine = (id: string): MakerInfo => {
      const info = known(id);
      if (info.host !== host) throw new AuthorizationError(`${id} does not live on this machine`);
      return info;
    };
    // One wrong line in a machine's list must not silence the others.
    const asked = [...new Set(body.ask)].flatMap((id) => { const info = makerInfo(id); return info?.host === host ? [info] : []; });
    if (asked.length < new Set(body.ask).size) logger.warn({ host, asked: body.ask.filter((id) => makerInfo(id)?.host !== host) }, 'A machine asks about makers that do not live there');
    const reports = body.reports.map((r): { info: MakerInfo; r: MakerReport } => ({ info: mine(r.id), r }));
    for (const { info, r } of reports) await reportMaker(info.id, r, now);
    if (!asked.length) return { makers: [] };
    const ids = asked.map((i) => i.id);
    const rows = await sql<Row[]>`SELECT * FROM harness.makers WHERE id = ANY(${ids})`;
    const by = new Map(rows.map((r) => [r.id, r]));
    // Makers tied to a type policy (e.g. types.missing_xi / types.pass_chain) stay OFF until that policy is also true.
    const policyKeys = [...new Set(asked.flatMap((i) => (i.requiresPolicy ? [i.requiresPolicy] : [])))];
    const policyOn = new Map(
      policyKeys.length
        ? (await sql<Array<{ key: string; on: boolean }>>`SELECT key, coalesce(value = 'true'::jsonb, false) AS on FROM harness.policies WHERE key = ANY(${policyKeys})`).map((r) => [r.key, r.on])
        : [],
    );
    const allowed = (id: string): boolean => {
      const info = makerInfo(id);
      return (by.get(id)?.on_switch ?? true) && (!info?.requiresPolicy || policyOn.get(info.requiresPolicy) === true);
    };
    // "May I run?" shows that its switch works. The minute's "anything to start?" does not.
    const fresh = body.take ? [] : ids.filter((id) => !by.get(id)?.connected_at);
    if (fresh.length) await sql`INSERT INTO harness.makers (id, connected_at) SELECT id, ${now} FROM unnest(${fresh}::text[]) AS id ON CONFLICT (id) DO UPDATE SET connected_at = coalesce(harness.makers.connected_at, excluded.connected_at)`;
    const due = body.take ? rows.filter((r) => allowed(r.id) && makerInfo(r.id)!.canRun && askOpen(r, now)).map((r) => r.id) : [];
    // Taken by exactly one caller, whatever else asks in the same second.
    const taken = due.length
      ? await sql<Array<{ id: string }>>`UPDATE harness.makers SET run_asked_at = NULL WHERE id = ANY(${due}) AND on_switch AND run_asked_at IS NOT NULL RETURNING id`
      : [];
    const start = new Set(taken.map((t) => t.id));
    return { makers: ids.map((id) => ({ id, on: allowed(id), run: start.has(id) })) };
  },
};
