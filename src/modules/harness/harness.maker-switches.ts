import { sql } from '../../db/index.js';
import { logger } from '../../core/logger.js';
import { startSweepInterval } from '../../core/sweep-interval.js';

// The switches of the makers outside HQ's own agents, as the game server uses them, and the one way a run is written
// down. Kept apart from harness.makers.ts so that a sweeper can ask without loading HQ.

/** The last switches read, so a sweeper can ask without waiting. A database that does not answer changes nothing. */
let switches = new Map<string, boolean>();
export const makerIsOn = (id: string): boolean => switches.get(id) ?? true;
export const setSwitch = (id: string, on: boolean): void => void switches.set(id, on);

export async function readSwitches(): Promise<void> {
  const rows = await sql<Array<{ id: string; on_switch: boolean }>>`SELECT id, on_switch FROM harness.makers`;
  switches = new Map(rows.map((r) => [r.id, r.on_switch]));
}

let stop: (() => void) | null = null;
export function startMakerSwitches(): void {
  if (stop) return;
  const read = () => void readSwitches().catch((error: unknown) => logger.warn({ err: error }, 'Maker switches could not be read'));
  read();
  stop = startSweepInterval(read, 30_000);
}

export type MakerReport =
  | { event: 'start' | 'alive'; says: string; run?: string }
  | { event: 'end'; result: 'ok' | 'failed' | 'nothing'; says: string; run?: string; secondsAgo?: number };

const KEEP_RUNS_DAYS = 60;

/** Writes down what a maker says. Every time is ours: a machine only says how long ago a run ended. */
export async function reportMaker(id: string, r: MakerReport, now: Date, db: typeof sql = sql): Promise<void> {
  if (r.event !== 'end') {
    const started = r.event === 'start' ? now : null;
    await db`
      INSERT INTO harness.makers AS m (id, seen_at, started_at, run_key, says) VALUES (${id}, ${now}, ${started}, ${r.run ?? null}, ${r.says})
      ON CONFLICT (id) DO UPDATE SET seen_at = greatest(m.seen_at, excluded.seen_at), started_at = coalesce(excluded.started_at, m.started_at),
        run_key = CASE WHEN excluded.started_at IS NULL THEN m.run_key ELSE excluded.run_key END,
        says = CASE WHEN excluded.says = '' THEN m.says ELSE excluded.says END`;
    return;
  }
  const finished = new Date(now.getTime() - (r.secondsAgo ?? 0) * 1_000);
  const key = r.run ?? null;
  // An end that came late does not replace a newer one, and does not end the run that started since.
  await db`
    INSERT INTO harness.makers AS m (id, seen_at, finished_at, result, last_ok_at, says) VALUES (${id}, ${now}, ${finished}, ${r.result}, ${r.result === 'ok' ? finished : null}, ${r.says})
    ON CONFLICT (id) DO UPDATE SET seen_at = greatest(m.seen_at, excluded.seen_at), result = excluded.result, says = excluded.says, last_ok_at = greatest(m.last_ok_at, excluded.last_ok_at),
      finished_at = CASE WHEN m.run_key = ${key} THEN greatest(excluded.finished_at, m.started_at)
        WHEN ${key}::text IS NOT NULL AND m.run_key IS NOT NULL AND m.started_at > coalesce(m.finished_at, '-infinity') THEN least(excluded.finished_at, m.started_at - interval '1 millisecond')
        ELSE excluded.finished_at END
      WHERE m.finished_at IS NULL OR m.finished_at < excluded.finished_at OR m.run_key = ${key}`;
  await db`INSERT INTO harness.maker_runs (maker_id, run_key, finished_at, result, says) VALUES (${id}, ${key}, ${finished}, ${r.result}, ${r.says}) ON CONFLICT DO NOTHING`;
  await db`DELETE FROM harness.maker_runs WHERE maker_id = ${id} AND finished_at < now() - make_interval(days => ${KEEP_RUNS_DAYS})`;
}

const tell = (id: string, r: MakerReport): void =>
  void reportMaker(id, r, new Date()).catch((error: unknown) => logger.warn({ err: error, maker: id }, 'A maker run could not be recorded'));

/** A sweeper of the game server tells HQ what it did. HQ missing it never stops the sweeper. */
export const makerRan = (id: string, result: 'ok' | 'failed' | 'nothing', says: string): void => tell(id, { event: 'end', result, says: says.slice(0, 300) });

const FAILS_IN_A_ROW = 5;
const told = new Map<string, { result: string; at: number; fails: number }>();
/** The same for something that works many times a minute: a change within a minute, no news every ten. One slow answer among many is not a failure. */
export function makerWorked(id: string, result: 'ok' | 'failed', says: string): void {
  const now = Date.now();
  const last = told.get(id) ?? { result: '', at: 0, fails: 0 };
  last.fails = result === 'failed' ? last.fails + 1 : 0;
  told.set(id, last);
  if (result === 'failed' && last.fails < FAILS_IN_A_ROW) return;
  if (now - last.at < (last.result === result ? 10 * 60_000 : 60_000)) return;
  Object.assign(last, { result, at: now });
  makerRan(id, result, says);
}
