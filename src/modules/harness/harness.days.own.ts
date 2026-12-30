import type { sql } from '../../db/index.js';
import { DARTS } from './harness.days.darts.js';
import { WHO_AM_I } from './harness.days.clues.js';
import type { DayMaker } from './harness.days.facts.js';
import type { Plan, PlannedDay } from './harness.days.remake.js';

// Games whose stored days HQ can put right though no maker of HQ draws them (harness.days.drawn.ts): a day keeps all of itself
// but what is wrong. harness.days.remake.ts puts such a day in place and takes it back, with the same care as every other.

type Db = typeof sql;

/** What came of trying. `waits`: nothing yet, but it may come. `person`: only a person can do it. `gone`: the day is not stored. */
export type Mended = { plan: Plan } | { waits: string } | { person: string } | { gone: true };

export interface OwnGame extends Required<Pick<DayMaker, 'label' | 'table' | 'column' | 'lock' | 'wrongNow'>> {
  /** The switch that lets HQ change its days without anybody asking (harness.policies). */
  store: string;
  /** Its name where answers that were tried are kept (harness.answer_finds). */
  finds: string;
  /** Waits for whoever else writes its days, and keeps them out until the transaction ends. */
  hold?(tx: Db): Promise<void>;
  /** Reads only. */
  plan(db: Db, day: string, now: Date): Promise<Mended>;
  /** What the two days are held against: the same words twice mean that nothing was corrected in between. A plan that says itself what it was made from (`word`) is held against that. */
  facts(db: Db, d: Pick<PlannedDay, 'day' | 'before' | 'after'>, held: boolean, now: Date): Promise<string>;
  /** Asked in the transaction that changes the day; a sentence stops it. */
  guard(tx: Db, d: PlannedDay): Promise<string | null>;
  /** What else is written with the day, and what is taken back with it. */
  stored(tx: Db, plan: string, d: PlannedDay): Promise<void>;
  /** Asked in the transaction that puts the old day back; a sentence stops it. */
  back?(tx: Db, now: object, old: object): Promise<string | null>;
  undone?(tx: Db, plan: string, day: string): Promise<void>;
}

const OWN = { pistas: WHO_AM_I, darts501: DARTS } satisfies Record<string, OwnGame>;
export type OwnKey = keyof typeof OWN;
export const ownGame = (game: string): OwnGame | undefined => (Object.hasOwn(OWN, game) ? OWN[game as OwnKey] : undefined);
