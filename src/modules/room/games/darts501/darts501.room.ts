import { randomInt } from 'node:crypto';
import { config } from '../../../../core/config.js';
import { logger } from '../../../../core/logger.js';
import { dartsGap } from '../../../darts501/darts501.gaps.js';
import { normalizeTyped } from '../../../footballers/footballers.text.js';
import { asD501Locale, d501CategorySchema, internCategory } from '../../../darts501/darts501.content.js';
import { darts501Coverage } from '../../../darts501/darts501.coverage.js';
import { D501, entriesOf, readDart } from '../../../darts501/darts501.rules.js';
import { boardPrepared, boardsCanBePrepared, prepareBoardFully } from '../../../tenable/tenable.identify.js';
import { tenableDirectories } from '../../../tenable/tenable.directories.js';
import { RoomContentUnavailable } from '../../../footballers/footballers.russian.js';
import type { RoomEngine } from '../../room.engine.js';
import {
  afterOutage, applyCommand, darts501CommandSchema, darts501PackSchema, legRevealed, LEGS, readAgainst, seatsChanged, standings, startMatch, tick, viewOf,
  type Darts501Command, type Darts501Content, type Darts501State,
} from './darts501.engine.js';

type DartsBoard = NonNullable<Darts501Content['boards']>[number];
/** The names a badly misspelt text is read against, built in slices and outside the match lock. Without them the dart is judged as before. */
const readNames = ({ directory, entries }: DartsBoard): Promise<void> => (config.NAME_NEAREST_LISTED === 'on'
  ? prepareBoardFully(directory, entries, () => [...entries.keys()]).catch((err: unknown) => logger.warn({ err }, 'The names of a Darts category could not be read ahead'))
  : Promise.resolve());

/** Asked once for each category: when its names cannot be read, its matches go on without them. */
const askedFor = new WeakSet<object>();
const namesFirst = (boards: readonly DartsBoard[]): boolean => {
  if (config.NAME_NEAREST_LISTED !== 'on' || !boardsCanBePrepared()) return false;
  const missing = boards.filter(({ directory, entries }) => !boardPrepared(directory, entries) && !askedFor.has(entries));
  for (const { entries } of missing) askedFor.add(entries);
  return missing.length > 0;
};

const TIERS = ['easy', 'medium', 'hard'] as const;

export const darts501RoomEngine: RoomEngine<Darts501Content, Darts501State, Darts501Command, null> = {
  game: 'darts501',
  version: 1,
  commandSchema: darts501CommandSchema,

  parseContent(raw) {
    const parsed = darts501PackSchema.safeParse(raw);
    return parsed.success ? { pack: { ...parsed.data, legs: parsed.data.legs.map(internCategory) }, boards: null } : null;
  },

  parseOptions: (raw) => (raw === null || raw === undefined ? null : undefined),

  /** One category of each tier, easiest first; the pool's picker prefers categories the seats have not been dealt lately. */
  async deal(pick) {
    const items = await pick(Object.fromEntries(TIERS.map((t) => [t, 1])));
    const legs = TIERS.map((tier) => items.find((item) => item.difficulty === tier)).flatMap((item) => {
      const parsed = item ? d501CategorySchema.safeParse(item.payload) : null;
      return parsed?.success ? [{ id: item!.item_id, category: parsed.data }] : [];
    });
    if (legs.length !== LEGS) return null;
    // Loaded here, before the match exists and outside any lock, so hydrating under the match lock never waits on a cold
    // load. A category whose names or coverage cannot be loaded is not dealt.
    const ready = await Promise.all(legs.map((l) => Promise.all([
      tenableDirectories.get('player', l.category.release),
      darts501Coverage.get(l.category.coverage),
    ]).then(() => true, () => false)));
    if (ready.includes(false)) return null;
    await Promise.all(legs.map(({ category }) => {
      const [directory, coverage] = [tenableDirectories.ready('player', category.release), darts501Coverage.ready(category.coverage)];
      return directory && coverage ? readNames({ directory, coverage, entries: entriesOf(category) }) : undefined;
    }));
    return { itemIds: legs.map((l) => l.id), content: { legs: legs.map((l) => l.category), seed: randomInt(0, 0x100000000) } };
  },

  /**
   * Under the match lock (`tx`) only what is in memory is used: a missing release or coverage is a retryable refusal and
   * the runtime prepares it before the lock on the next call, so no cold load ever holds a match lock.
   */
  async hydrate(content, _state, tx) {
    if (content.boards) return content;
    if (tx) {
      // Only loads that have finished: a load still running would be awaited while the match lock is held.
      const boards = content.pack.legs.map((category) => {
        const directory = tenableDirectories.ready('player', category.release);
        const coverage = darts501Coverage.ready(category.coverage);
        return directory && coverage ? { directory, coverage, entries: entriesOf(category) } : null;
      });
      if (boards.some((b) => b === null)) throw new RoomContentUnavailable();
      const held = boards as DartsBoard[];
      // Every server reads a dart alike: one that has not read the category's names yet does that first, before the lock.
      if (namesFirst(held)) throw new RoomContentUnavailable();
      return { pack: content.pack, boards: held };
    }
    const boards = await Promise.all(content.pack.legs.map(async (category) => {
      const [directory, coverage] = await Promise.all([tenableDirectories.get('player', category.release), darts501Coverage.get(category.coverage)]);
      return { directory, coverage, entries: entriesOf(category) };
    }));
    await Promise.all(boards.map(readNames));
    return { pack: content.pack, boards };
  },

  start: (seats, content, nowMs) => startMatch(seats, content, nowMs),
  tick: (state, _content, nowMs) => tick(state, nowMs),
  afterOutage: (state, _content, nowMs) => afterOutage(state, nowMs),
  seatsChanged: (state, changes, nowMs) => seatsChanged(state, changes, nowMs),
  apply: (state, content, seat, command, nowMs) => applyCommand(state, content, seat, command, nowMs),
  terminal: (state) => (state.phase === 'over' ? 'completed' : state.phase === 'cancelled' ? 'cancelled' : null),
  standings: (state) => standings(state),
  view: (state, content, seat, locale) => viewOf(state, content, seat, asD501Locale(locale)),

  /** The answer `seat` just gave (thrown or free) as a content gap, judged against the leg it was given in. */
  gaps(before, after, content, seat) {
    const last = after.last;
    if (!last || last === before.last || last.seat !== seat || !last.t) return [];
    const gap = dartsGap(last.v, last.t, last.e, content.pack.legs[before.leg], content.boards?.[before.leg]?.directory ?? null);
    return gap ? [gap] : [];
  },

  /**
   * A refused text is reportable only once its leg is over (never as a way to test numbers), and only when the leg's
   * category does not score it. The subject is the category; the resolved id is who the text was read as.
   */
  refusal(state, content, round, text) {
    if (!Number.isInteger(round) || round < 0 || round >= LEGS || !legRevealed(state, round) || !content.boards || !normalizeTyped(text)) return null;
    const category = content.pack.legs[round];
    const read = readDart(readAgainst(content.boards[round]), new Set(), D501.start, text, null);
    if (!read.free && read.value !== null) return null;
    return { release: category.release, subject: category.id, resolvedPid: read.eid };
  },
};
