import { AsyncLocalStorage } from 'node:async_hooks';
import { logger } from '../../core/logger.js';
import type { sql } from '../../db/index.js';
import { keyOf, type Kept, shortly } from './harness.since.js';

// The rounds of the servers that start HQ's work (harness.reports.ts): every half hour, and every three minutes. Every server has
// them. What is written down here lets HQ say that they stopped, or that one step fails again and again (harness.output.ts).

type Db = typeof sql;
export const ROUNDS = { half: 'rounds.half', quick: 'rounds.quick' } as const;

/** `gaveWay`: another server was at this step, so this one did nothing and knows nothing of how it went. */
const step = new AsyncLocalStorage<{ gaveWay: boolean }>();
/** Said by whoever finds the lock of its work taken. */
export const gaveWay = (): void => { const s = step.getStore(); if (s) s.gaveWay = true; };

export class Round {
  private readonly began = new Date();
  private readonly failed: string[] = [];
  private readonly done: string[] = [];
  private readonly left: string[] = [];
  /** Every step had its turn: a name nobody runs any more is forgotten. */
  whole = false;
  constructor(private readonly name: string) {}
  /** One step, caught on its own: one that cannot run must not stop the ones after it. `what`: the sentence for its failure. */
  async run(what: string, work: () => Promise<unknown>): Promise<void> {
    const mine = { gaveWay: false };
    try {
      await step.run(mine, work);
      (mine.gaveWay ? this.left : this.done).push(what);
    } catch (err) {
      logger.warn({ err }, what);
      this.failed.push(what);
    }
  }
  /** That it came to its end. The time a step began to fail stays until one server has finished that step; one that gave way changes nothing. */
  async over(): Promise<void> {
    await shortly((tx) => this.note(tx)).catch((err: unknown) => logger.warn({ err }, 'The round could not be written down'));
  }
  async note(tx: Db): Promise<void> {
    const [key, at] = [keyOf(this.name), this.began.toISOString()];
    await tx`INSERT INTO harness.policies (key, value, note) VALUES (${key}, ${tx.json({ at: new Date(0).toISOString(), of: {} })}, 'Written by HQ itself: the rounds of its servers') ON CONFLICT (key) DO NOTHING`;
    const [row] = await tx<Array<{ value: Kept }>>`SELECT value FROM harness.policies WHERE key = ${key} FOR UPDATE`;
    const old = row!.value;
    const known = new Set([...this.failed, ...this.left]);
    const of = Object.fromEntries([
      ...Object.entries(old.of).filter(([what]) => !this.done.includes(what) && (known.has(what) || !this.whole)),
      ...this.failed.filter((what) => !(what in old.of)).map((what) => [what, at]),
    ]);
    // A round that began before the one that wrote last knows less than what stands there, however late it ends.
    await tx`UPDATE harness.policies SET value = ${tx.json({ at, of })}, updated_at = now() WHERE key = ${key} AND (value ->> 'at')::timestamptz < ${at}::timestamptz`;
  }
}

/** When such a round last came to its end on any server, by when it began, and since when each step of it fails. Null: none was noted yet. */
export async function roundState(db: Db, name: string): Promise<{ at: Date; broken: Map<string, Date> } | null> {
  const [row] = await db<Array<{ value: Kept }>>`SELECT value FROM harness.policies WHERE key = ${keyOf(name)}`;
  return row ? { at: new Date(row.value.at), broken: new Map(Object.entries(row.value.of).map(([what, at]) => [what, new Date(at)])) } : null;
}
