import { inSlices } from '../../../../core/index-build.js';
import { everyRecord, type Universe } from '../../../footballers/footballers.universe.js';

/**
 * The chain itself, shared by the room game and the solo daily: which footballer a text names on a letter, and which
 * well-known footballer the game supplies to start a chain. Pure: randomness comes from a seed and a counter, so every
 * replica (and every replay) picks the same names.
 */
export type Verdict = 'ok' | 'unknown' | 'letter' | 'repeat';

/** A starting name must leave real choice: at least this many unused footballers on its last letter. */
const MIN_OPTIONS = 8;
/** How well known a starting name must be. */
export const START_MIN_FAME = 40;

/** mulberry32 over (seed, counter): one independent draw per counter value. */
export function draw(seed: number, counter: number): number {
  let t = (seed ^ Math.imul(counter + 1, 0x9e3779b1)) >>> 0;
  t = (t + 0x6d2b79f5) >>> 0;
  let r = Math.imul(t ^ (t >>> 15), 1 | t);
  r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
  return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
}

/** Start names are split in two stable halves, so a room never opens with a name the daily keeps for itself. */
export type StartBucket = 0 | 1;
export function startBucket(pid: string): StartBucket {
  let h = 0x811c9dc5;
  for (let i = 0; i < pid.length; i += 1) h = Math.imul(h ^ pid.charCodeAt(i), 0x01000193);
  return ((h >>> 0) % 2) as StartBucket;
}

/** A footballer with two records on this letter is one answer. */
const answersFor = (universe: Universe, letter: string, pid: string): boolean =>
  (universe.player(pid)?.records?.find((record) => universe.starts(record).includes(letter)) ?? pid) === pid;

const answersByLetter = new WeakMap<Universe, Map<string, ReadonlySet<string>>>();
/** The footballers who answer a letter, each under one record (worked out once per release: a chain asks for every letter). */
function answersOn(universe: Universe, letter: string): ReadonlySet<string> {
  let letters = answersByLetter.get(universe);
  if (!letters) answersByLetter.set(universe, (letters = new Map()));
  let answers = letters.get(letter);
  if (!answers) {
    answers = new Set(universe.starting(letter).filter((pid) => answersFor(universe, letter, pid)));
    letters.set(letter, answers);
  }
  return answers;
}

function unusedOn(universe: Universe, letter: string, played: ReadonlySet<string>): number {
  const answers = answersOn(universe, letter);
  let count = answers.size;
  for (const pid of everyRecord(played, universe.player)) if (answers.has(pid)) count -= 1;
  return count;
}

const poolKey = (bucket: StartBucket | null, minFame: number): string => `${bucket}:${minFame}`;
const startPools = new WeakMap<Universe, Map<string, string[]>>();
/** Every footballer of a bucket at least this well known, in a fixed order (computed once per release). */
function startPool(universe: Universe, bucket: StartBucket | null, minFame: number): string[] {
  let pools = startPools.get(universe);
  if (!pools) startPools.set(universe, (pools = new Map()));
  const key = poolKey(bucket, minFame);
  let pool = pools.get(key);
  if (!pool) {
    const seen = new Set<string>();
    pool = [];
    for (const letter of universe.alphabet) {
      for (const pid of universe.starting(letter)) {
        if (seen.has(pid)) continue;
        seen.add(pid);
        const player = universe.player(pid)!;
        if (player.fame >= minFame && (bucket === null || startBucket(pid) === bucket)) pool.push(pid);
      }
    }
    pool.sort();
    pools.set(key, pool);
  }
  return pool;
}

/** Short: nobody waits for it, and others play meanwhile. */
const WARM_SLICE_MS = 5;
const warmed = new WeakSet<Universe>();
const warming = new WeakMap<Universe, Promise<void>>();
export const startsReady = (universe: Universe): boolean => warmed.has(universe);
/**
 * Works out what `pickStart` needs of a release before anybody plays on it, in slices: at once it holds every player on
 * this server up for a second. Without it `pickStart` still works all of it out itself, with the same result.
 */
export function warmStarts(universe: Universe): Promise<void> {
  if (warmed.has(universe)) return Promise.resolve();
  let work = warming.get(universe);
  if (!work) {
    work = (async () => {
      let letters = answersByLetter.get(universe);
      if (!letters) answersByLetter.set(universe, (letters = new Map()));
      const known: Record<StartBucket, Set<string>> = { 0: new Set(), 1: new Set() };
      const answers = new Map<string, Set<string>>();
      // One run over all letters: the pauses count across them.
      const all = function* (): Generator<[string, string]> {
        for (const letter of universe.alphabet) {
          answers.set(letter, new Set());
          for (const pid of universe.starting(letter)) yield [letter, pid];
        }
      };
      await inSlices(all(), ([letter, pid]) => {
        if (answersFor(universe, letter, pid)) answers.get(letter)!.add(pid);
        if (universe.player(pid)!.fame >= START_MIN_FAME) known[startBucket(pid)].add(pid);
      }, WARM_SLICE_MS);
      for (const [letter, found] of answers) if (!letters.has(letter)) letters.set(letter, found);
      let pools = startPools.get(universe);
      if (!pools) startPools.set(universe, (pools = new Map()));
      for (const bucket of [0, 1] as const) {
        const key = poolKey(bucket, START_MIN_FAME);
        if (!pools.has(key)) pools.set(key, [...known[bucket]].sort());
      }
      warmed.add(universe);
    })().finally(() => { warming.delete(universe); });
    warming.set(universe, work);
  }
  return work;
}

/**
 * A well-known footballer nobody has used, whose last letter still has plenty of answers; null when the release has
 * nobody left. `random` is one draw in [0, 1).
 */
export function pickStart(universe: Universe, played: ReadonlySet<string>, bucket: StartBucket, random: number): string | null {
  const used = everyRecord(played, universe.player);
  const open = new Map<string, number>();
  const openOn = (letter: string): number => {
    let count = open.get(letter);
    if (count === undefined) { count = unusedOn(universe, letter, used); open.set(letter, count); }
    return count;
  };
  // A name that can answer its own last letter, under any record of the man, must not count itself as its continuation.
  const options = (pid: string) => openOn(universe.last(pid)) - ((universe.player(pid)?.records ?? [pid]).some((id) => universe.starts(id).includes(universe.last(pid))) ? 1 : 0);
  // The caller's half first, however little is left of it: the other half is the last resort.
  const tiers: Array<[StartBucket | null, number, number]> = [[bucket, START_MIN_FAME, MIN_OPTIONS], [bucket, 0, MIN_OPTIONS], [bucket, 0, 1], [null, 0, 1]];
  for (const [from, minFame, minOptions] of tiers) {
    const list = startPool(universe, from, minFame).filter((pid) => !used.has(pid) && universe.last(pid) !== '' && options(pid) >= minOptions);
    if (list.length) return list[Math.min(list.length - 1, Math.floor(random * list.length))];
  }
  return null;
}

export interface Judgement { verdict: Verdict; pid: string | null }

/** What a typed text is on this letter: a footballer who starts with it and is still free, or why not. */
export function judge(universe: Universe, played: ReadonlySet<string>, letter: string, text: string): Judgement {
  const used = everyRecord(played, universe.player);
  const candidates = universe.understood(text);
  const onLetter = candidates.filter((pid) => universe.starts(pid).includes(letter));
  const pick = onLetter.find((pid) => !used.has(pid));
  if (pick !== undefined) return { verdict: 'ok', pid: pick };
  if (candidates.length === 0) return { verdict: 'unknown', pid: null };
  return onLetter.length ? { verdict: 'repeat', pid: onLetter[0] } : { verdict: 'letter', pid: candidates[0] };
}

/** A refused text is a footballer's first name alone: the player is asked for the surname. */
export const surnameNeeded = (universe: Universe, verdict: Verdict, text: string): boolean => verdict === 'unknown' && universe.firstNamed(text).length > 0;

/** True when nobody unused is left on the letter: the game then supplies a fresh name. */
export const letterExhausted = (universe: Universe, used: ReadonlySet<string>, letter: string): boolean => unusedOn(universe, letter, used) === 0;

/** A few well-known unused footballers on a letter, to show when a turn was lost. */
export function examplesOn(universe: Universe, played: ReadonlySet<string>, letter: string, limit: number): string[] {
  const used = everyRecord(played, universe.player);
  const shown: string[] = [];
  for (const pid of universe.starting(letter)) {
    if (used.has(pid)) continue;
    for (const record of everyRecord([pid], universe.player)) used.add(record);
    shown.push(universe.player(pid)!.name);
    if (shown.length >= limit) break;
  }
  return shown;
}

export interface FootballerFactRecord {
  pid: string;
  /** Durable identity of the real person; two pids with the same personId are twin records of one footballer. */
  personId: string;
  name: string;
  game: string;
  aliases: readonly string[];
}

/**
 * Compares every footballer indexed in a Name Chain release against our football records: every pid must exist in the
 * records, its full name and game name (which governs the chain's letters) must match, every accepted alias must belong
 * to that footballer, and twin records of the same real person must be linked so a player cannot be accepted twice.
 */
export function universeRecordProblems(
  universe: Universe,
  records: ReadonlyMap<string, FootballerFactRecord>,
): string[] {
  const problems: string[] = [];
  const indexed = new Set<string>();
  for (const letter of universe.alphabet) {
    for (const pid of universe.starting(letter)) indexed.add(pid);
  }
  const byPerson = new Map<string, string[]>();
  for (const pid of [...indexed].sort()) {
    const player = universe.player(pid);
    if (!player) continue;
    const rec = records.get(pid);
    if (!rec) {
      problems.push(`${pid} (${player.name}): not in our football records`);
      continue;
    }
    if (player.name !== rec.name) problems.push(`${pid}: claims name “${player.name}”, records say “${rec.name}”`);
    if (player.game !== rec.game) problems.push(`${pid}: claims game name “${player.game}”, records say “${rec.game}”`);
    const allowed = new Set(rec.aliases);
    for (const alias of player.aliases) {
      if (!allowed.has(alias)) problems.push(`${pid}: alias “${alias}” is not in our records`);
    }
    const list = byPerson.get(rec.personId);
    if (list) list.push(pid);
    else byPerson.set(rec.personId, [pid]);
  }
  for (const [personId, pids] of byPerson) {
    if (pids.length < 2) continue;
    for (const pid of pids) {
      const linked = new Set(universe.player(pid)?.records ?? [pid]);
      const missing = pids.filter((other) => !linked.has(other));
      if (missing.length) {
        problems.push(`${pid} (${personId}): unlinked twin record ${missing.join(', ')}`);
      }
    }
  }
  return problems;
}
