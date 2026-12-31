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

/** `of`: since when a step fails. `ran`: when a step that ended, well or not, had begun, the last time. */
interface Noted extends Kept { ran?: Record<string, string> }

export class Round {
  private readonly began = new Date();
  /** The steps that really ran: when each began, and whether it went well. */
  private readonly ran = new Map<string, { at: string; ok: boolean }>();
  private readonly left = new Set<string>();
  /** Every step had its turn: a name nobody runs any more is forgotten. */
  whole = false;
  constructor(private readonly name: string) {}
  /** One step, caught on its own: one that cannot run must not stop the ones after it. `what`: the sentence for its failure. */
  async run(what: string, work: () => Promise<unknown>): Promise<void> {
    const mine = { gaveWay: false }, at = new Date().toISOString();
    try {
      await step.run(mine, work);
      if (mine.gaveWay) this.left.add(what);
      else this.ran.set(what, { at, ok: true });
    } catch (err) {
      logger.warn({ err }, what);
      this.ran.set(what, { at, ok: false });
    }
  }
  /** That it came to its end. The time a step began to fail stays until one server has finished that step; one that gave way changes nothing. */
  async over(): Promise<void> {
    await shortly((tx) => this.note(tx)).catch((err: unknown) => logger.warn({ err }, 'The round could not be written down'));
  }
  async note(tx: Db): Promise<void> {
    const [key, at] = [keyOf(this.name), this.began.toISOString()];
    await tx`INSERT INTO harness.policies (key, value, note) VALUES (${key}, ${tx.json({ at, of: {} })}, 'Written by HQ itself: the rounds of its servers') ON CONFLICT (key) DO NOTHING`;
    // Held until it is written: two rounds that end together do not write over each other.
    const [row] = await tx<Array<{ value: Noted }>>`SELECT value FROM harness.policies WHERE key = ${key} FOR UPDATE`;
    const old = row!.value;
    const [of, ran] = [{ ...old.of }, { ...old.ran }];
    for (const [what, { at: then, ok }] of this.ran) {
      // Another server ran this step later than this one did and ended it earlier: that is how it stands.
      if (then <= (ran[what] ?? '')) continue;
      ran[what] = then;
      if (ok) delete of[what];
      else of[what] ??= then;
    }
    if (this.whole && at >= old.at) for (const what of new Set([...Object.keys(of), ...Object.keys(ran)])) if (!this.ran.has(what) && !this.left.has(what)) { delete of[what]; delete ran[what]; }
    await tx`UPDATE harness.policies SET value = ${tx.json({ at: old.at > at ? old.at : at, of, ran })}, updated_at = now() WHERE key = ${key}`;
  }
}

/** When such a round last came to its end on any server, by when it began, and since when each step of it fails. Null: none was noted yet. */
export async function roundState(db: Db, name: string): Promise<{ at: Date; broken: Map<string, Date> } | null> {
  const [row] = await db<Array<{ value: Kept }>>`SELECT value FROM harness.policies WHERE key = ${keyOf(name)}`;
  return row ? { at: new Date(row.value.at), broken: new Map(Object.entries(row.value.of).map(([what, at]) => [what, new Date(at)])) } : null;
}
